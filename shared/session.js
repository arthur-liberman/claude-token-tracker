// Per-model usage for a whole Claude Code session, from every file Claude Code
// writes for it:
//
//   <project dir>/<session id>.jsonl                main transcript
//   <project dir>/<session id>/subagents/**.jsonl   subagent transcripts
//   <project dir>/<session id>/subagents/**.record  background model calls
//                                                   (e.g. conversation compaction)
//
// Each API call found is counted exactly (tokens + cost, per model). Some calls
// are logged nowhere (session titles, web page summaries…), but Claude Code
// keeps its own running per-model totals in "cost-state" entries of the main
// transcript. For each model, whichever is larger wins: Claude Code's totals
// when they include unlogged calls, our count when those totals lag behind the
// latest turns. cost-state is an internal, undocumented format, so everything
// still works (with exact counts only) if it changes or disappears.

import { createReadStream, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { messageCost } from './pricing.js';

/**
 * @typedef {{ input: number, output: number, cacheCreate: number, cacheRead: number, cost: number }} Tokens
 * @typedef {Tokens & { model: string, calls: number, source: 'counted' | 'claude-code' }} ModelUsage
 * @typedef {{ model: string | null }} FileState  per-file parse state
 */

const zero = () => ({ input: 0, output: 0, cacheCreate: 0, cacheRead: 0, cost: 0, calls: 0 });

export class SessionUsage {
  constructor() {
    /** @type {Map<string, Tokens & { calls: number }>} */
    this.counted = new Map();
    /** @type {Map<string, Tokens> | null} latest cost-state totals */
    this.reported = null;
    /** @type {Set<string>} message / request ids already counted */
    this.seen = new Set();
    /** @type {string | null} working directory of the first user entry */
    this.cwd = null;
    /** @type {string | null} earliest / latest ISO timestamp in the main transcript */
    this.firstTimestamp = null;
    this.lastTimestamp = null;
  }

  /**
   * Add one parsed JSONL entry.
   * @param {any} entry
   * @param {FileState} file  state for the file the entry came from
   * @param {boolean} [main]  entry is from the main transcript
   * @returns {boolean} whether the totals changed
   */
  add(entry, file, main = false) {
    if (!entry || typeof entry !== 'object') return false;

    if (this.cwd === null && main && entry.type === 'user' && typeof entry.cwd === 'string') this.cwd = entry.cwd;
    if (main && typeof entry.timestamp === 'string') {
      if (!this.firstTimestamp || entry.timestamp < this.firstTimestamp) this.firstTimestamp = entry.timestamp;
      if (!this.lastTimestamp || entry.timestamp > this.lastTimestamp) this.lastTimestamp = entry.timestamp;
    }

    // API response in a (main or subagent) transcript. Several entries are
    // written per streamed response; only the final one has stop_reason.
    if (entry.type === 'assistant') {
      const msg = entry.message;
      if (!msg?.usage || !msg.stop_reason || msg.model === '<synthetic>') return false;
      return this.count(msg.id ?? entry.requestId, msg.model, msg.usage);
    }

    // Background model call log: a "sent" record names the model, the
    // following "came" record has the usage.
    const att = entry.attachment;
    if (entry.type === 'attachment' && att?.type === 'model_call') {
      if (typeof att.sent?.model === 'string') file.model = att.sent.model;
      if (att.came?.usage) return this.count(att.came.requestId, att.came.model ?? file.model, att.came.usage);
      return false;
    }

    if (main && entry.type === 'cost-state' && entry.modelUsage && typeof entry.modelUsage === 'object') {
      /** @type {Map<string, Tokens>} */
      const reported = new Map();
      for (const [model, u] of Object.entries(entry.modelUsage)) {
        if (!u || typeof u !== 'object') continue;
        reported.set(model, {
          input: u.inputTokens ?? 0,
          output: u.outputTokens ?? 0,
          cacheCreate: u.cacheCreationInputTokens ?? 0,
          cacheRead: u.cacheReadInputTokens ?? 0,
          cost: u.costUSD ?? 0,
        });
      }
      this.reported = reported;
      return true;
    }
    return false;
  }

  /** @param {string | undefined} id @param {string | null | undefined} model @param {any} usage */
  count(id, model, usage) {
    if (id) {
      if (this.seen.has(id)) return false;
      this.seen.add(id);
    }
    const key = model || 'unknown';
    let m = this.counted.get(key);
    if (!m) this.counted.set(key, m = zero());
    m.input += usage.input_tokens ?? 0;
    m.output += usage.output_tokens ?? 0;
    m.cacheCreate += usage.cache_creation_input_tokens ?? 0;
    m.cacheRead += usage.cache_read_input_tokens ?? 0;
    m.cost += messageCost(model, usage);
    m.calls++;
    return true;
  }

  /** Per-model usage, most expensive first. @returns {ModelUsage[]} */
  models() {
    const names = new Set([...this.counted.keys(), ...(this.reported?.keys() ?? [])]);
    /** @type {ModelUsage[]} */
    const out = [];
    for (const model of names) {
      const c = this.counted.get(model) ?? zero();
      const r = this.reported?.get(model);
      if (r && r.cost > c.cost + 1e-9) {
        out.push({ model, ...r, calls: c.calls, source: 'claude-code' });
      } else if (c.calls > 0) {
        out.push({ model, ...c, source: 'counted' });
      }
    }
    return out.sort((a, b) => b.cost - a.cost);
  }

  /** Session totals over models(). @returns {Tokens & { calls: number, model: string | null }} */
  totals() {
    const t = { ...zero(), model: /** @type {string | null} */ (null) };
    for (const m of this.models()) {
      t.input += m.input; t.output += m.output;
      t.cacheCreate += m.cacheCreate; t.cacheRead += m.cacheRead;
      t.cost += m.cost; t.calls += m.calls;
      t.model ??= m.model;   // most expensive model labels the session
    }
    return t;
  }
}

/** Directory holding a session's subagent and background-call logs. */
export function sessionSideDir(transcriptPath) {
  return transcriptPath.replace(/\.jsonl$/, '');
}

/**
 * Subagent / background-call log files for a session (recursive).
 * @param {string} transcriptPath
 * @returns {string[]}
 */
export function sessionSideFiles(transcriptPath) {
  const out = [];
  const walk = (dir, depth) => {
    let names;
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (depth < 4) walk(p, depth + 1); }
      else if (name.endsWith('.jsonl') || name.endsWith('.jsonl.record')) out.push(p);
    }
  };
  walk(join(sessionSideDir(transcriptPath), 'subagents'), 0);
  return out.sort();
}

/**
 * Call `onEntry` with every parsed line of a JSONL file.
 * @param {string} filePath @param {(entry: any) => void} onEntry
 * @returns {Promise<number>} number of lines read
 */
export function readEntries(filePath, onEntry) {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(filePath, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let lines = 0;
    rl.on('line', (line) => {
      lines++;
      if (!line.trim()) return;
      try { onEntry(JSON.parse(line)); } catch { /* malformed line */ }
    });
    rl.on('close', () => resolve(lines));
    rl.on('error', reject);
    stream.on('error', reject);
  });
}

/**
 * Read a whole session: main transcript, subagent transcripts and background
 * call logs. Throws if the main transcript can't be read.
 * @param {string} transcriptPath
 * @returns {Promise<{ usage: SessionUsage, mainLines: number }>}
 */
export async function readSessionUsage(transcriptPath) {
  const usage = new SessionUsage();
  const read = (path, main) => {
    /** @type {FileState} */
    const file = { model: null };
    return readEntries(path, (entry) => usage.add(entry, file, main));
  };
  const mainLines = await read(transcriptPath, true);
  for (const f of sessionSideFiles(transcriptPath)) {
    try { await read(f, false); } catch { /* unreadable side file */ }
  }
  return { usage, mainLines };
}
