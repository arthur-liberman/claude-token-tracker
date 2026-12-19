// Drill-down into one Claude Code session: every prompt, the API calls made to
// answer it, the subagents it started, and how efficiently the agent worked.
//
// Built from the same files as session.js (which documents them) with the same
// per-call accounting, so the calls listed here add up to its exact counts.
//
// A "prompt" is a message the user sent. Everything that follows until the next
// one belongs to it, including work triggered by background task notifications
// and subagent reports. A "turn" is one API call.

import { readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { messageCost } from './pricing.js';
import { SessionUsage, readEntries, sessionSideFiles } from './session.js';
import { shellReads, stripHeredocs } from './shell-reads.js';

// Efficiency checks
const GIT_HISTORY = /\bgit\s+(?:-C\s+\S+\s+)?(?:log|show|blame)\b/;
const BUILD = new RegExp(String.raw`\b(?:gradlew|dotnet\s+(?:build|test|run|publish)|adb\s|deploy[\w-]*\.sh` +
  String.raw`|(?:npm|pnpm|yarn|bun)\s+(?:run\s+\S*(?:build|test|check|lint|package)|test|build)` +
  String.raw`|(?:cargo|go|swift|mix)\s+(?:build|test|check|clippy|run)|xcodebuild|mvnw?\s|make\s|cmake\s+--build` +
  String.raw`|pytest|vitest|jest|tsc\b|esbuild|vsce\s+package)`);
const RULE_OR_PLAN = /\/\.(?:cursor|claude)\/rules\/|\/(?:CLAUDE|AGENTS)\.md$|\/docs\/plan\.md$|\/docs\/closed\//;
const DOC_FILE = /\.(?:md|mdc)$|\.canvas\.tsx$/;
// Command output and logs: rereading or tailing them is normal.
const OUTPUT_FILE = /^\/(?:tmp|dev|proc)\/|\.(?:log|output)$/;
const SMALL_FILE_LINES = 800;
const SMALL_FILE_MAX_BYTES = 1024 * 1024;

const PREVIEW = 300;

const zero = () => ({ input: 0, output: 0, cacheCreate: 0, cacheRead: 0, cost: 0 });
const addTo = (t, c) => {
  t.input += c.input; t.output += c.output;
  t.cacheCreate += c.cacheCreate; t.cacheRead += c.cacheRead; t.cost += c.cost;
};
const oneLine = (s, max = PREVIEW) => {
  const t = s.slice(0, max * 4).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

/** Text of a message's content (string or blocks), without injected reminders. */
function textOf(content) {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text ?? '').join(' ') : '';
  return text
    .replace(/<(system-reminder|ide_selection|ide_opened_file)>[\s\S]*?<\/\1>/g, ' ');
}

function attachmentNote(content) {
  if (!Array.isArray(content)) return '';
  const kinds = content.map(p => p?.type).filter(t => t === 'image' || t === 'document');
  return kinds.length ? `[${[...new Set(kinds)].join(', ')}]` : '';
}

/** One-line description of a tool call. */
function describeTool(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const s = i.description ?? i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.query ?? i.url ?? i.skill ?? i.prompt;
  // A leading "cd … &&" says little about what a command does
  return typeof s === 'string' ? oneLine(s === i.command ? s.replace(/^\s*cd\s+[^\s;&|]+\s*(?:&&|;|\n)\s*/, '') : s, 120) : '';
}

const emptyStats = () => ({
  turns: 0, toolTurns: 0, toolCalls: 0, reads: 0,
  slicedReads: 0, duplicateReads: 0, rulePlanReads: 0, gitHistory: 0, broadSearches: 0, builds: 0,
});

/** Efficiency grade, from turns and wasteful reads. */
export function grade(stats) {
  const waste = stats.slicedReads + stats.duplicateReads + stats.rulePlanReads + stats.gitHistory;
  if (stats.turns <= 10 && waste === 0) return 'excellent';
  if (stats.turns <= 12) return 'good';
  if (stats.turns <= 22) return 'moderate';
  return 'high-churn';
}

/** The calls of one prompt (main thread) or one subagent. */
class Thread {
  constructor() {
    this.calls = [];
    this.stats = emptyStats();
    this.seenPaths = new Set();
  }
}

export class SessionDetail {
  constructor() {
    this.title = null;
    this.customTitle = null;
    /** @type {any[]} */
    this.prompts = [];
    /** @type {any[]} subagents in order of appearance */
    this.agents = [];
    /** @type {any[]} background calls (e.g. compaction) */
    this.background = [];
    this.compactions = [];
    /** API calls by message id: content blocks arrive in separate entries */
    this.byId = new Map();
    this.backgroundIds = new Set();
    this.toolIds = new Set();
    /** Agent/Task launches by tool_use id */
    this.launches = new Map();
    this.slashCommand = null;
    this.lineCounts = new Map();
  }

  /** Parse state for one of the session's files; pass it to add(). */
  file(path, main) {
    const state = { model: null, main, agent: null };
    const id = /^agent-(.+)\.jsonl$/.exec(basename(path))?.[1];
    if (!main && id) {
      state.agent = { id, path, meta: null, thread: new Thread(), firstText: '', start: null };
      this.agents.push(state.agent);
    }
    return state;
  }

  /**
   * Add one parsed JSONL entry.
   * @returns {boolean} whether anything shown changed
   */
  add(entry, file) {
    if (!entry || typeof entry !== 'object') return false;
    if (file.agent && !file.agent.start && entry.timestamp) file.agent.start = entry.timestamp;

    switch (entry.type) {
      case 'assistant': return this.addAssistant(entry, file);
      case 'user': return this.addUser(entry, file);
      case 'attachment': return this.addAttachment(entry, file);
      case 'ai-title':
        if (!file.main || typeof entry.aiTitle !== 'string' || entry.aiTitle === this.title) return false;
        this.title = entry.aiTitle;
        return true;
      case 'custom-title':
        if (!file.main || typeof entry.customTitle !== 'string') return false;
        this.customTitle = entry.customTitle;
        return true;
      case 'system':
        if (!file.main || entry.subtype !== 'compact_boundary') return false;
        this.compactions.push({
          timestamp: entry.timestamp ?? null,
          trigger: entry.compactMetadata?.trigger ?? null,
          preTokens: entry.compactMetadata?.preTokens ?? null,
        });
        return true;
    }
    return false;
  }

  startPrompt(content, timestamp) {
    const text = oneLine(textOf(content));
    const note = attachmentNote(content);
    this.prompts.push({
      text: [note, text].filter(Boolean).join(' ') || '(empty prompt)',
      timestamp: timestamp ?? null,
      thread: new Thread(),
    });
    this.slashCommand = null;
    return true;
  }

  addUser(entry, file) {
    const content = entry.message?.content;
    if (file.agent) {
      if (!file.agent.firstText && !entry.isMeta) file.agent.firstText = oneLine(textOf(content));
      return false;
    }
    if (!file.main || entry.isMeta || entry.isCompactSummary || entry.isSidechain) return false;
    if (Array.isArray(content) && content.some(p => p?.type === 'tool_result')) return false;

    const text = textOf(content).trim();
    if (typeof entry.origin?.kind === 'string' && entry.origin.kind !== 'human') return false;
    if (/^\[Request interrupted/.test(text) || /^<(task-notification|agent-message|bash-)/.test(text)) return false;
    // Slash commands only count as prompts if the model answers them;
    // <local-command-stdout> follows those handled locally (/model, /compact…).
    if (/^<local-command-/.test(text)) { this.slashCommand = null; return false; }
    const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1];
    if (name) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? '';
      this.slashCommand = { text: `${name} ${args}`.trim(), timestamp: entry.timestamp };
      return false;
    }
    return this.startPrompt(content, entry.timestamp);
  }

  addAttachment(entry, file) {
    const att = entry.attachment;
    // A message sent while the agent was working
    if (att?.type === 'queued_command' && file.main) {
      return att.origin?.kind === 'human' && !att.isMeta && this.startPrompt(att.prompt, att.timestamp ?? entry.timestamp);
    }
    if (att?.type !== 'model_call') return false;
    if (typeof att.sent?.model === 'string') file.model = att.sent.model;
    if (!att.came?.usage) return false;
    const id = att.came.requestId;
    if (id) {
      if (this.backgroundIds.has(id) || this.byId.has(id)) return false;
      this.backgroundIds.add(id);
    }
    this.background.push({
      ...this.callFrom(att.came.model ?? file.model, att.came.usage, entry.timestamp),
      label: typeof att.source === 'string' ? att.source : 'background',
    });
    return true;
  }

  callFrom(model, usage, timestamp) {
    return {
      model: model || 'unknown',
      timestamp: timestamp ?? null,
      input: usage.input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
      cacheCreate: usage.cache_creation_input_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      cost: messageCost(model, usage),
      thinking: usage.output_tokens_details?.thinking_tokens ?? 0,
      tools: [],
    };
  }

  /** Thread new calls in this file belong to. */
  currentThread(file) {
    if (file.agent) return file.agent.thread;
    if (this.slashCommand) {
      const { text, timestamp } = this.slashCommand;
      this.startPrompt(text, timestamp);
    } else if (this.prompts.length === 0) {
      this.startPrompt('(before the first prompt)', null);
    }
    return this.prompts[this.prompts.length - 1].thread;
  }

  addAssistant(entry, file) {
    const msg = entry.message;
    if (!msg || msg.model === '<synthetic>') return false;
    const id = msg.id ?? entry.requestId;
    let rec = id ? this.byId.get(id) : undefined;
    if (!rec) {
      rec = { thread: this.currentThread(file), call: null, tools: [], text: '', hadTools: false };
      if (id) this.byId.set(id, rec);
    }

    let changed = false;
    if (!rec.call && msg.usage && msg.stop_reason) {
      rec.call = this.callFrom(msg.model, msg.usage, entry.timestamp);
      rec.call.effort = typeof entry.effort === 'string' ? entry.effort : null;
      rec.call.tools = rec.tools;
      rec.call.text = rec.text;
      rec.thread.calls.push(rec.call);
      rec.thread.stats.turns++;
      if (rec.hadTools) rec.thread.stats.toolTurns++;
      changed = true;
    }
    for (const part of Array.isArray(msg.content) ? msg.content : []) {
      if (part?.type === 'text' && typeof part.text === 'string' && !rec.text) {
        rec.text = oneLine(part.text);
        if (rec.call) { rec.call.text = rec.text; changed = true; }
      } else if (part?.type === 'tool_use') {
        if (part.id) {
          if (this.toolIds.has(part.id)) continue;
          this.toolIds.add(part.id);
        }
        rec.tools.push({ name: part.name ?? '?', text: describeTool(part.name, part.input) });
        if (!rec.hadTools) {
          rec.hadTools = true;
          if (rec.call) rec.thread.stats.toolTurns++;
        }
        this.countTool(part, rec.thread, entry.cwd ?? null, file);
        changed = true;
      }
    }
    return changed;
  }

  countTool(part, thread, cwd, file) {
    const s = thread.stats;
    const input = part.input && typeof part.input === 'object' ? part.input : {};
    s.toolCalls++;
    switch (part.name) {
      case 'Read': {
        if (typeof input.file_path !== 'string') break;
        const path = isAbsolute(input.file_path) || !cwd ? input.file_path : join(cwd, input.file_path);
        this.countRead(path, 'offset' in input || 'limit' in input, thread);
        break;
      }
      case 'Grep': {
        const glob = String(input.glob ?? '');
        if ((!glob && !input.type && !input.path) || glob.includes('.md')) s.broadSearches++;
        break;
      }
      case 'Bash': {
        if (typeof input.command !== 'string') break;
        const command = stripHeredocs(input.command);
        if (GIT_HISTORY.test(command)) s.gitHistory++;
        if (BUILD.test(command)) s.builds++;
        const found = shellReads(input.command, cwd);
        for (const r of found.reads) this.countRead(r.path, r.sliced, thread);
        s.broadSearches += found.broadSearches;
        break;
      }
      case 'Agent':
      case 'Task':
        if (part.id) {
          this.launches.set(part.id, {
            thread, agentOf: file.agent,
            type: String(input.subagent_type ?? 'general-purpose'),
            description: oneLine(String(input.description ?? ''), 120),
            model: input.model ? String(input.model) : null,
          });
        }
        break;
    }
  }

  countRead(path, sliced, thread) {
    if (OUTPUT_FILE.test(path)) return;
    const s = thread.stats;
    s.reads++;
    if (sliced && this.isSmallSource(path)) s.slicedReads++;
    if (thread.seenPaths.has(path)) s.duplicateReads++;
    thread.seenPaths.add(path);
    if (RULE_OR_PLAN.test(path)) s.rulePlanReads++;
  }

  /** Small enough to read whole. Judged by the file as it is now; missing files count as small. */
  isSmallSource(path) {
    if (DOC_FILE.test(path)) return false;
    let small = this.lineCounts.get(path);
    if (small === undefined) {
      small = true;
      try {
        const st = statSync(path);
        if (st.isFile()) {
          small = st.size <= SMALL_FILE_MAX_BYTES && readFileSync(path, 'latin1').split('\n').length <= SMALL_FILE_LINES;
        }
      } catch { /* missing or unreadable */ }
      this.lineCounts.set(path, small);
    }
    return small;
  }

  /**
   * Plain-data view of the session.
   * @param {SessionUsage} usage  totals of the same files
   */
  build(usage) {
    // Subagent details, and which tool call started each
    for (const a of this.agents) {
      if (a.meta) continue;
      try { a.meta = JSON.parse(readFileSync(a.path.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch { /* not written (yet) */ }
    }
    const started = new Set();
    const promptOf = new Map(this.prompts.map((p, i) => [p.thread, i]));
    const promptAt = (ts) => {
      let at = 0;
      if (ts) this.prompts.forEach((p, i) => { if (p.timestamp && p.timestamp <= ts) at = i; });
      return at;
    };

    const prompts = this.prompts.map((p, i) => ({
      index: i + 1, text: p.text, timestamp: p.timestamp,
      totals: zero(), models: new Map(),
      stats: p.thread.stats, grade: grade(p.thread.stats),
      calls: p.thread.calls, agents: [], background: [], compactions: [], missing: [],
    }));
    // Files can hold calls without any prompt, e.g. only a background log
    if (prompts.length === 0 && (this.agents.length || this.background.length)) {
      prompts.push({
        index: 1, text: '(before the first prompt)', timestamp: null, totals: zero(), models: new Map(),
        stats: emptyStats(), grade: grade(emptyStats()), calls: [], agents: [], background: [], compactions: [], missing: [],
      });
    }

    const placed = new Map();
    const place = (a, guard) => {
      if (placed.has(a)) return placed.get(a);
      const launch = a.meta?.toolUseId ? this.launches.get(a.meta.toolUseId) : undefined;
      if (launch) started.add(a.meta.toolUseId);
      let prompt, depth = 0;
      if (launch?.agentOf && launch.agentOf !== a && guard < 10) {
        const parent = place(launch.agentOf, guard + 1);
        prompt = parent.prompt; depth = parent.depth + 1;
      } else {
        prompt = (launch && promptOf.get(launch.thread)) ?? promptAt(a.start);
      }
      const r = { prompt, depth, launch };
      placed.set(a, r);
      return r;
    };

    const count = (p, c) => {
      addTo(p.totals, c);
      let m = p.models.get(c.model);
      if (!m) p.models.set(c.model, m = { model: c.model, calls: 0, ...zero() });
      addTo(m, c); m.calls++;
    };
    for (const p of prompts) for (const c of p.calls) count(p, c);

    const agentStats = emptyStats();
    const addAgent = (a) => {
      const { prompt, depth, launch } = place(a, 0);
      const p = prompts[prompt];
      const { calls, stats } = a.thread;
      const totals = zero();
      const models = {};
      for (const c of calls) { addTo(totals, c); count(p, c); models[c.model] = (models[c.model] ?? 0) + 1; }
      for (const k of Object.keys(agentStats)) agentStats[k] += stats[k];
      p.agents.push({
        id: a.id, depth,
        type: a.meta?.agentType ?? launch?.type ?? 'agent',
        description: a.meta?.description || launch?.description || a.firstText || '(no description)',
        models, totals, stats, grade: grade(stats), calls,
      });
      // Agents this one started go right after it
      for (const b of this.agents) if (b !== a && !done.has(b) && place(b, 0).launch?.agentOf === a) { done.add(b); addAgent(b); }
    };
    const done = new Set();
    const ordered = [...this.agents].sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''));
    // Nested agents are added by their parent; the second pass only catches leftovers
    for (const nested of [false, true]) {
      for (const a of ordered) {
        if (done.has(a) || (!nested && place(a, 0).depth > 0)) continue;
        done.add(a);
        addAgent(a);
      }
    }

    for (const c of this.background) {
      const p = prompts[promptAt(c.timestamp)];
      p.background.push(c);
      count(p, c);
    }
    for (const c of this.compactions) prompts[promptAt(c.timestamp)]?.compactions.push(c);
    for (const [id, l] of this.launches) {
      if (started.has(id)) continue;
      const i = promptOf.get(l.thread) ?? (l.agentOf ? place(l.agentOf, 0).prompt : 0);
      prompts[i]?.missing.push({ type: l.type, description: l.description, model: l.model });
    }

    const stats = emptyStats();
    const listed = zero();
    for (const p of prompts) {
      addTo(listed, p.totals);
      for (const k of Object.keys(stats)) stats[k] += p.stats[k];
    }
    const totals = usage.totals();
    return {
      title: this.customTitle ?? this.title,
      totals, models: usage.models(),
      // Cost in Claude Code's own totals of calls it logged nowhere
      unloggedCost: Math.max(0, totals.cost - listed.cost),
      stats, agentStats, agentCount: this.agents.length,
      missingAgents: prompts.reduce((n, p) => n + p.missing.length, 0),
      compactions: this.compactions.length,
      prompts: prompts.map(p => ({ ...p, models: [...p.models.values()].sort((a, b) => b.cost - a.cost) })),
    };
  }
}

/**
 * Read a whole session with its drill-down. Throws if the main transcript can't be read.
 * @param {string} transcriptPath
 */
export async function readSessionDetail(transcriptPath) {
  const usage = new SessionUsage();
  const detail = new SessionDetail();
  const read = (path, main) => {
    const file = detail.file(path, main);
    const usageFile = { model: null };
    return readEntries(path, (entry) => { usage.add(entry, usageFile, main); detail.add(entry, file); });
  };
  await read(transcriptPath, true);
  for (const f of sessionSideFiles(transcriptPath)) {
    try { await read(f, false); } catch { /* unreadable side file */ }
  }
  return detail.build(usage);
}
