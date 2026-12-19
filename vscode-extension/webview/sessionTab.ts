// The Session tab: one session's prompts, the API calls (turns) and subagents
// behind each, and efficiency checks; plus a list of recent sessions.

import type { AgentDetail, Call, Grade, PromptDetail, SessionDetailData, Stats } from '../../shared/detail.js';
import type { ModelUsage, Tokens } from '../../shared/session.js';
import type { DetailMessage, SessionListRow, SessionView } from '../src/messages';
import { breakdownTable, e, fmtC, fmtT, shortModel, shortPath } from './dom';

type Sort = 'newest' | 'oldest' | 'cost';
export interface SessionTabState { view: SessionView; sort: Sort }

const GRADES: Record<Grade, [string, string]> = {
  'excellent': ['Excellent', 'At most 10 turns, no wasteful reads'],
  'good': ['Good', 'At most 12 turns'],
  'moderate': ['Moderate', 'At most 22 turns: fine for work across several modules'],
  'high-churn': ['High churn', 'More than 22 turns: look for loops, sliced reads and rereads'],
};

const CHECKS: [keyof Stats, string, string][] = [
  ['slicedReads', 'Sliced reads', 'Partial reads of source files under 800 lines, which could be read whole'],
  ['duplicateReads', 'Repeated reads', 'Reads of a file already read for the same prompt'],
  ['rulePlanReads', 'Rule / plan reads', 'Reads of rules, CLAUDE.md, AGENTS.md or plan documents'],
  ['gitHistory', 'Git history', 'Commands using git log, show or blame'],
  ['broadSearches', 'Broad searches', 'Searches of the whole tree, or of .md files. Not part of the grade'],
];

const tokensOf = (t: Tokens) => t.input + t.output + t.cacheCreate + t.cacheRead;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const perTurn = (s: Stats) => (s.toolTurns ? s.toolCalls / s.toolTurns : 0).toFixed(1);

function time(ts: string | null, withDate = false): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const today = d.toDateString() === new Date().toDateString();
  return withDate && !today ? `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${t}` : t;
}

const title = (text: string) => e('div', { class: 'section-title' }, [text]);
const note = (text: string) => e('div', { class: 'note' }, [text]);
const subhead = (text: string) => e('div', { class: 'subhead' }, [text]);

type ModelLine = Tokens & { model: string; calls: number; source?: string };

function modelTable(models: ModelLine[], total?: Tokens & { calls: number }): HTMLElement {
  const row = (name: string, tip: string, t: Tokens, calls: number, cls = '') =>
    e('tr', cls ? { class: cls } : {}, [
      e('td', { title: tip }, [name]),
      e('td', {}, [calls ? `${calls}` : '—']),
      ...[t.input, t.cacheCreate, t.cacheRead, t.output].map(n =>
        e('td', { title: n.toLocaleString() }, [fmtT(n)])),
      e('td', { class: 'cost' }, [fmtC(t.cost)]),
    ]);
  const body = e('tbody', {}, models.map(m =>
    row(shortModel(m.model) + (m.source === 'claude-code' ? ' *' : ''), m.model, m, m.calls)));
  if (total && models.length > 1) body.append(row('TOTAL', '', total, total.calls, 'total-row'));
  const heads: [string, string][] = [
    ['Model', ''], ['Calls', 'API calls'], ['In', 'Uncached input'], ['C.wr', 'Cache writes'],
    ['C.rd', 'Cache reads'], ['Out', 'Output, including thinking'],
  ];
  return e('table', {}, [
    e('thead', {}, [e('tr', {}, [
      ...heads.map(([h, tip]) => e('th', tip ? { title: tip } : {}, [h])),
      e('th', { class: 'cost' }, ['Cost']),
    ])]),
    body,
  ]);
}

function gradeBadge(grade: Grade): HTMLElement {
  const [label, tip] = GRADES[grade];
  return e('span', { class: `grade grade-${grade}`, title: tip }, [label]);
}

function efficiency(s: Stats, grade?: Grade): HTMLElement {
  const head = e('div', { class: 'eff-head' }, [
    e('span', { title: 'A turn is one API call. Tools per turn counts only turns that used tools; 2 or more means good batching.' }, [
      `${plural(s.turns, 'turn')} · ${plural(s.toolCalls, 'tool call')} (${perTurn(s)}/turn) · ${plural(s.builds, 'build/test')}`,
    ]),
  ]);
  if (grade) head.append(gradeBadge(grade));
  return e('div', {}, [
    head,
    e('div', { class: 'checks' }, CHECKS.map(([key, label, tip]) =>
      e('span', { class: s[key] ? 'check hit' : 'check', title: `${tip}. Target: 0` }, [`${label} ${s[key]}`]))),
  ]);
}

/** "Bash ×2, Read" */
function toolNames(call: Call): string {
  const counts = new Map<string, number>();
  for (const t of call.tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
  return [...counts].map(([name, n]) => name.replace(/^mcp__/, '') + (n > 1 ? ` ×${n}` : '')).join(', ');
}

export class SessionTab {
  state: SessionTabState;
  private detail: DetailMessage | null = null;
  private sessions: SessionListRow[] | null = null;
  private open = new Set<string>();

  constructor(
    saved: SessionTabState | undefined,
    private readonly host: { rerender(): void; viewChanged(): void },
  ) {
    this.state = { view: saved?.view ?? { kind: 'live' }, sort: saved?.sort ?? 'newest' };
  }

  setDetail(d: DetailMessage): void {
    const v = this.state.view;
    // Ignore answers to a view the user has left
    if (v.kind === 'list' || d.live !== (v.kind === 'live') || (v.kind === 'session' && d.sessionId !== v.sessionId)) return;
    if (this.detail?.sessionId !== d.sessionId) this.open.clear();
    this.detail = d;
    this.host.rerender();
  }

  setSessions(rows: SessionListRow[]): void {
    this.sessions = rows;
    if (this.state.view.kind === 'list') this.host.rerender();
  }

  private go(view: SessionView): void {
    this.state.view = view;
    if (view.kind !== 'list') { this.detail = null; this.open.clear(); }
    this.host.rerender();
    this.host.viewChanged();
  }

  private link(text: string, onClick: () => void, key = text): HTMLElement {
    const b = e('button', { class: 'link', 'data-key': key }, [text]);
    b.addEventListener('click', onClick);
    return b;
  }

  // A row that expands; its body is only built while open.
  private fold(key: string, cls: string, head: (Node | string)[], body: () => (Node | string)[]): HTMLElement {
    const isOpen = this.open.has(key);
    const button = e('button', { class: 'fold-head', 'data-key': key, 'aria-expanded': `${isOpen}` }, [
      e('span', { class: 'chevron' }, [isOpen ? '▾' : '▸']),
      e('span', { class: 'fold-main' }, head),
    ]);
    button.addEventListener('click', () => {
      if (!this.open.delete(key)) this.open.add(key);
      this.host.rerender();
    });
    const el = e('div', { class: `fold ${cls}` }, [button]);
    if (isOpen) el.append(e('div', { class: 'fold-body' }, body()));
    return el;
  }

  render(liveModels: ModelUsage[] | undefined): HTMLElement {
    const view = this.state.view;
    if (view.kind === 'list') return this.renderList();

    const wrap = e('div');
    const nav = e('div', { class: 'nav' }, [this.link('‹ Recent sessions', () => this.go({ kind: 'list' }))]);
    if (view.kind === 'session') nav.append(this.link('Current session', () => this.go({ kind: 'live' })));
    wrap.append(nav);

    const d = this.detail;
    if (d?.error) { wrap.append(e('div', { class: 'empty' }, [d.error])); return wrap; }
    if (!d?.detail) {
      if (d && d.live) {
        wrap.append(e('div', { class: 'empty' }, ['No Claude Code session in this workspace yet.']));
      } else {
        if (view.kind === 'live' && liveModels?.length) wrap.append(title('Current session'), modelTable(liveModels));
        wrap.append(e('div', { class: 'empty' }, ['Loading…']));
      }
      return wrap;
    }
    this.renderSession(wrap, d, d.detail);
    return wrap;
  }

  private renderSession(wrap: HTMLElement, msg: DetailMessage, d: SessionDetailData): void {
    wrap.append(
      e('div', { class: 'session-name' }, [d.title ?? d.prompts[0]?.text ?? 'Untitled session']),
      e('div', { class: 'model-meta', title: msg.sessionId ?? '' }, [
        [msg.live ? 'Current session' : '', msg.project ? shortPath(msg.project) : '', (msg.sessionId ?? '').slice(0, 8)]
          .filter(Boolean).join(' · '),
      ]),
    );
    if (d.prompts.length === 0) {
      wrap.append(e('div', { class: 'empty' }, ['No responses in this session yet.']));
      return;
    }

    wrap.append(modelTable(d.models, d.totals));
    if (d.models.some(m => m.source === 'claude-code')) {
      wrap.append(note("* From Claude Code's own running totals, which also cover calls not written to any log."));
    }

    wrap.append(title('Efficiency'), efficiency(d.stats));
    const facts = [plural(d.prompts.length, 'prompt'), plural(d.compactions, 'compaction')];
    if (d.agentCount) {
      facts.push(`${plural(d.agentCount, 'subagent')} with ${plural(d.agentStats.turns, 'turn')} and ` +
        `${plural(d.agentStats.toolCalls, 'tool call')} (${perTurn(d.agentStats)}/turn)`);
    }
    if (d.missingAgents) facts.push(`${plural(d.missingAgents, 'subagent')} without a transcript`);
    wrap.append(note(facts.join(' · ')));

    const select = e('select', { class: 'sort', 'data-key': 'sort', 'aria-label': 'Sort responses' }, (
      [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['cost', 'Most expensive first']] as [Sort, string][]
    ).map(([value, label]) => e('option', value === this.state.sort ? { value, selected: '' } : { value }, [label]))) as HTMLSelectElement;
    select.addEventListener('change', () => { this.state.sort = select.value as Sort; this.host.rerender(); });
    wrap.append(e('div', { class: 'list-head' }, [title('Responses'), select]));

    const prompts = [...d.prompts];
    if (this.state.sort === 'newest') prompts.reverse();
    if (this.state.sort === 'cost') prompts.sort((a, b) => b.totals.cost - a.totals.cost);
    for (const p of prompts) wrap.append(this.renderPrompt(p));

    if (d.unloggedCost >= 0.005) {
      wrap.append(note(`${fmtC(d.unloggedCost)} of the session's cost is for calls Claude Code didn't log, such as ` +
        'session titles, so it is in the total but in none of the responses.'));
    }
  }

  private renderPrompt(p: PromptDetail): HTMLElement {
    const key = `p${p.index}`;
    const meta = [time(p.timestamp, true), plural(p.stats.turns, 'turn'), `${fmtT(tokensOf(p.totals))} tokens`];
    if (p.agents.length) meta.push(plural(p.agents.length, 'subagent'));
    if (p.compactions.length) meta.push('compacted');
    const head = [
      e('span', { class: 'fold-line' }, [
        e('span', { class: 'prompt-text', title: p.text }, [`#${p.index} ${p.text}`]),
        e('span', { class: 'cost' }, [fmtC(p.totals.cost)]),
      ]),
      e('span', { class: 'fold-line meta' }, [
        e('span', {}, [meta.filter(Boolean).join(' · ')]),
        ...(p.stats.turns ? [gradeBadge(p.grade)] : []),
      ]),
    ];
    return this.fold(key, 'prompt', head, () => {
      const out: (Node | string)[] = [];
      const calls = p.models.reduce((n, m) => n + m.calls, 0);
      if (p.models.length) out.push(modelTable(p.models, { ...p.totals, calls }));
      if (p.stats.turns) out.push(subhead('Efficiency'), efficiency(p.stats));
      for (const c of p.compactions) {
        const size = c.preTokens ? ` at ${fmtT(c.preTokens)} tokens` : '';
        out.push(note(`${time(c.timestamp)} Conversation compacted${c.trigger ? ` (${c.trigger})` : ''}${size}`));
      }
      if (p.agents.length || p.missing.length) {
        out.push(subhead('Subagents'));
        for (const a of p.agents) out.push(this.renderAgent(a, key));
        for (const m of p.missing) out.push(note(`${m.type}: ${m.description || '(no description)'} — no transcript`));
      }
      if (p.calls.length) {
        out.push(subhead('Turns'));
        p.calls.forEach((c, i) => out.push(this.renderCall(c, `${i + 1}`, `${key}.${i}`)));
      }
      if (p.background.length) {
        out.push(subhead('Background calls'));
        p.background.forEach((c, i) => out.push(this.renderCall(c, '', `${key}.b${i}`)));
      }
      return out;
    });
  }

  private renderAgent(a: AgentDetail, parentKey: string): HTMLElement {
    const key = `${parentKey}.a${a.id}`;
    const models = Object.entries(a.models).sort((x, y) => y[1] - x[1])
      .map(([m, n], _, all) => shortModel(m) + (all.length > 1 ? ` ×${n}` : '')).join(', ');
    const el = this.fold(key, 'agent', [
      e('span', { class: 'fold-line' }, [
        e('span', { class: 'prompt-text', title: a.description }, [a.description]),
        e('span', { class: 'cost' }, [fmtC(a.totals.cost)]),
      ]),
      e('span', { class: 'fold-line meta' }, [
        e('span', {}, [[a.type, models, plural(a.stats.turns, 'turn'), `${fmtT(tokensOf(a.totals))} tokens`].filter(Boolean).join(' · ')]),
        ...(a.stats.turns ? [gradeBadge(a.grade)] : []),
      ]),
    ], () => [
      efficiency(a.stats),
      ...a.calls.map((c, i) => this.renderCall(c, `${i + 1}`, `${key}.${i}`)),
    ]);
    if (a.depth) el.style.marginLeft = `${Math.min(a.depth, 4) * 12}px`;
    return el;
  }

  private renderCall(c: Call, n: string, key: string): HTMLElement {
    const what = c.label ?? (toolNames(c) || 'Reply');
    const does = c.tools.length ? c.tools.find(t => t.text)?.text : c.text;
    return this.fold(key, 'call', [
      e('span', { class: 'fold-line' }, [
        e('span', { class: 'call-what', title: c.tools.map(t => `${t.name}: ${t.text}`).join('\n') || (c.text ?? '') }, [
          n ? `${n}. ${what}` : what,
          ...(does ? [e('span', { class: 'meta' }, [` ${does}`])] : []),
        ]),
        e('span', { class: 'meta', title: `${tokensOf(c).toLocaleString()} tokens` }, [fmtT(tokensOf(c))]),
        e('span', { class: 'cost call-cost' }, [fmtC(c.cost)]),
      ]),
    ], () => {
      const meta = [time(c.timestamp), shortModel(c.model)];
      if (c.effort) meta.push(`${c.effort} effort`);
      if (c.thinking) meta.push(`${fmtT(c.thinking)} thinking tokens`);
      const out: (Node | string)[] = [
        e('div', { class: 'model-meta' }, [meta.filter(Boolean).join(' · ')]),
        breakdownTable(c.model, {
          input: c.input, output: c.output, cache_create: c.cacheCreate, cache_read: c.cacheRead, cost: c.cost,
        }),
      ];
      if (c.text) out.push(e('div', { class: 'call-text' }, [c.text]));
      for (const t of c.tools) {
        out.push(e('div', { class: 'call-tool' }, [e('b', {}, [t.name]), t.text ? ` ${t.text}` : '']));
      }
      return out;
    });
  }

  private renderList(): HTMLElement {
    const wrap = e('div', {}, [
      e('div', { class: 'nav' }, [this.link('‹ Current session', () => this.go({ kind: 'live' }))]),
      title('Recent sessions'),
    ]);
    if (!this.sessions) { wrap.append(e('div', { class: 'empty' }, ['Loading…'])); return wrap; }
    if (!this.sessions.length) { wrap.append(e('div', { class: 'empty' }, ['No sessions recorded yet.'])); return wrap; }
    for (const row of this.sessions) {
      const s = row.summary;
      const lines = [
        e('span', { class: 'fold-line' }, [
          e('span', { class: 'prompt-text' }, [s?.title ?? `Session ${row.sessionId.slice(0, 8)}`]),
          e('span', { class: 'cost' }, [fmtC(row.cost)]),
        ]),
        e('span', { class: 'meta' }, [`${shortPath(row.project).split('/').pop()} · ${time(row.updated, true)}`]),
      ];
      if (s) {
        const facts = [
          plural(s.prompts, 'prompt'), plural(s.stats.turns, 'turn'),
          `${plural(s.stats.toolCalls, 'tool')} (${perTurn(s.stats)}/turn)`,
          `${s.stats.slicedReads} sliced`, `${s.stats.duplicateReads} repeated`,
        ];
        if (s.compactions) facts.push(plural(s.compactions, 'compaction'));
        if (s.agents) facts.push(`${plural(s.agents, 'subagent')} (${plural(s.agentTurns, 'turn')})`);
        lines.push(e('span', { class: 'meta' }, [facts.join(' · ')]));
      } else {
        lines.push(e('span', { class: 'meta' }, [row.missing ? 'Transcript no longer available' : 'Reading transcript…']));
      }
      const b = e('button', { class: 'session-row', 'data-key': row.sessionId, title: row.project }, lines);
      if (row.missing) b.setAttribute('disabled', '');
      else b.addEventListener('click', () => this.go({ kind: 'session', sessionId: row.sessionId }));
      wrap.append(b);
    }
    return wrap;
  }
}
