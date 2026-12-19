// Webview script — runs in the browser context inside VSCode's sandbox.
// Communicates with the extension host via acquireVsCodeApi().postMessage().

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

interface ProjectRow { project_path: string; input: number; output: number; cache_create: number; cache_read: number; cost: number; sessions: number; }
interface DayRow { date: string; input: number; output: number; cache_create: number; cache_read: number; cost: number; sessions: number; projects: number; }
interface AllTimeRow { input: number; output: number; cache_create: number; cache_read: number; cost: number; sessions: number; projects: number; }
interface ModelRow { model: string | null; input: number; output: number; cache_create: number; cache_read: number; cost: number; sessions: number; calls?: number; }
interface LiveModel { model: string; input: number; output: number; cacheCreate: number; cacheRead: number; cost: number; calls: number; source: 'counted' | 'claude-code'; }
interface LiveCounts { sessionId: string; inputTokens: number; outputTokens: number; cacheCreateTokens: number; cacheReadTokens: number; costUsd: number; model: string | null; turnCount: number; models?: LiveModel[]; }
interface DashboardData { today: ProjectRow[]; week: DayRow[]; allTime: AllTimeRow | undefined; topProjects: ProjectRow[]; byModel: ModelRow[]; todayDate: string; }

import { breakdownTable, e, fmtC, fmtT, pct, shortModel, shortPath } from './dom';
import { SessionTab, type SessionTabState } from './sessionTab';
import type { DetailMessage, SessionListRow } from '../src/messages';

const vscodeApi = acquireVsCodeApi();

// ── State ─────────────────────────────────────────────────────────────────────

// Restore what was shown last time so reopening the view is instant;
// fresh data follows once the extension answers the 'ready' message.
interface SavedState { dashboard: DashboardData | null; live: LiveCounts | null; activeTab: string; session?: SessionTabState; }
const saved = vscodeApi.getState() as SavedState | undefined;

let dashboard: DashboardData | null = saved?.dashboard ?? null;
let live: LiveCounts | null = saved?.live ?? null;
let activeTab = saved?.activeTab ?? 'today';

const sessionTab = new SessionTab(saved?.session, {
  rerender: () => { saveState(); if (activeTab === 'session') renderContent(); },
  viewChanged: () => announceView(),
});

function saveState(): void {
  vscodeApi.setState({ dashboard, live, activeTab, session: sessionTab.state } satisfies SavedState);
}

// Tell the extension what the Session tab shows, so it only sends that.
function announceView(): void {
  vscodeApi.postMessage({ type: 'view', view: activeTab === 'session' ? sessionTab.state.view : undefined });
}

function selectTab(tab: string): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach(t =>
    t.classList.toggle('active', t.dataset['tab'] === tab));
  saveState();
  announceView();
  renderContent();
  document.getElementById('content')!.scrollTop = 0;
}

// ── Render ────────────────────────────────────────────────────────────────────

function render(): void {
  renderContent();
  renderLiveBar();
}

function renderContent(): void {
  const content = document.getElementById('content')!;
  if (activeTab === 'session') {
    // Re-rendered on every live update: keep the scroll position and focus.
    const top = content.scrollTop;
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.['key'];
    content.replaceChildren(sessionTab.render(live?.models));
    content.scrollTop = top;
    if (focused) content.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    return;
  }
  content.innerHTML = '';
  if (!dashboard) {
    content.append(e('div', { class: 'empty' }, ['Loading…']));
    return;
  }

  switch (activeTab) {
    case 'today':   content.append(renderToday(dashboard)); break;
    case 'week':    content.append(renderWeek(dashboard)); break;
    case 'alltime': content.append(renderAllTime(dashboard)); break;
    case 'model':   content.append(renderByModel(dashboard)); break;
  }
}

function projectTable(rows: ProjectRow[]): HTMLElement {
  const wrap = document.createDocumentFragment();

  const thead = e('thead', {}, [
    e('tr', {}, [
      e('th', {}, ['Project']),
      e('th', {}, ['Sess']),
      e('th', {}, ['Input']),
      e('th', {}, ['Output']),
      e('th', {}, ['Cache']),
      e('th', { class: 'cost' }, ['Cost']),
    ]),
  ]);

  const tbody = document.createElement('tbody');
  let totalIn = 0, totalOut = 0, totalC = 0, totalCr = 0, totalSess = 0, totalCost = 0;

  for (const row of rows) {
    const cost = row.cost;
    totalIn += row.input; totalOut += row.output; totalC += row.cache_create; totalCr += row.cache_read;
    totalSess += row.sessions; totalCost += cost;
    tbody.append(e('tr', {}, [
      e('td', { title: row.project_path }, [shortPath(row.project_path)]),
      e('td', {}, [`${row.sessions}`]),
      e('td', {}, [fmtT(row.input)]),
      e('td', {}, [fmtT(row.output)]),
      e('td', {}, [fmtT(row.cache_read)]),
      e('td', { class: 'cost' }, [fmtC(cost)]),
    ]));
  }

  tbody.append(e('tr', { class: 'total-row' }, [
    e('td', {}, ['TOTAL']),
    e('td', {}, [`${totalSess}`]),
    e('td', {}, [fmtT(totalIn)]),
    e('td', {}, [fmtT(totalOut)]),
    e('td', {}, [fmtT(totalCr)]),
    e('td', { class: 'cost' }, [fmtC(totalCost)]),
  ]));

  const table = e('table', {});
  table.append(thead, tbody);
  const container = document.createElement('div');
  container.append(table);
  return container;
}

function renderToday(d: DashboardData): HTMLElement {
  const wrap = document.createElement('div');
  const title = e('div', { class: 'section-title' }, [`Today · ${d.todayDate}`]);
  wrap.append(title);
  if (d.today.length === 0) {
    wrap.append(e('div', { class: 'empty' }, ['No sessions today yet.']));
  } else {
    wrap.append(projectTable(d.today));
  }
  return wrap;
}

function renderWeek(d: DashboardData): HTMLElement {
  const wrap = document.createElement('div');
  wrap.append(e('div', { class: 'section-title' }, ['Last 7 days']));

  if (d.week.length === 0) {
    wrap.append(e('div', { class: 'empty' }, ['No sessions in the last 7 days.']));
    return wrap;
  }

  const thead = e('thead', {}, [
    e('tr', {}, [
      e('th', {}, ['Date']),
      e('th', {}, ['Sess']),
      e('th', {}, ['Projects']),
      e('th', {}, ['Input']),
      e('th', {}, ['Output']),
      e('th', { class: 'cost' }, ['Cost']),
    ]),
  ]);

  const tbody = document.createElement('tbody');
  for (const row of d.week) {
    const cost = row.cost;
    tbody.append(e('tr', {}, [
      e('td', {}, [row.date]),
      e('td', {}, [`${row.sessions}`]),
      e('td', {}, [`${row.projects}`]),
      e('td', {}, [fmtT(row.input)]),
      e('td', {}, [fmtT(row.output)]),
      e('td', { class: 'cost' }, [fmtC(cost)]),
    ]));
  }

  const table = e('table', {});
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

function renderAllTime(d: DashboardData): HTMLElement {
  const wrap = document.createElement('div');
  wrap.append(e('div', { class: 'section-title' }, ['All time']));

  if (d.allTime) {
    const at = d.allTime;
    const cost = at.cost;
    const grid = e('div', { class: 'stat-grid' }, [
      e('div', { class: 'stat-card' }, [e('div', { class: 'label' }, ['Sessions']), e('div', { class: 'value' }, [`${at.sessions}`])]),
      e('div', { class: 'stat-card' }, [e('div', { class: 'label' }, ['Projects']), e('div', { class: 'value' }, [`${at.projects}`])]),
      e('div', { class: 'stat-card' }, [e('div', { class: 'label' }, ['Total input']), e('div', { class: 'value' }, [fmtT(at.input + at.cache_read)])]),
      e('div', { class: 'stat-card' }, [e('div', { class: 'label' }, ['Est. cost']), e('div', { class: 'value cost' }, [fmtC(cost)])]),
    ]);
    wrap.append(grid);
  }

  wrap.append(e('div', { class: 'section-title' }, ['Top projects']));
  if (d.topProjects.length > 0) {
    wrap.append(projectTable(d.topProjects));
  } else {
    wrap.append(e('div', { class: 'empty' }, ['No data yet.']));
  }

  return wrap;
}

// One card per model, with its token breakdown.
function modelCard(name: string, title: string, row: ModelRow, totalCost: number, model: string | null): HTMLElement {
  const meta = [`${row.sessions} session${row.sessions === 1 ? '' : 's'}`];
  if (row.calls) meta.push(`${row.calls} call${row.calls === 1 ? '' : 's'}`);
  const share = pct(row.cost, totalCost);
  if (share) meta.push(`${share} of total`);

  const table = breakdownTable(model, row);

  return e('div', { class: 'model-card' }, [
    e('div', { class: 'model-head' }, [
      e('span', { class: 'model-name', title }, [name]),
      e('span', { class: 'cost' }, [fmtC(row.cost)]),
    ]),
    e('div', { class: 'model-meta' }, [meta.join(' · ')]),
    table,
  ]);
}

function renderByModel(d: DashboardData): HTMLElement {
  const wrap = document.createElement('div');
  wrap.append(e('div', { class: 'section-title' }, ['By model · all time']));

  if (d.byModel.length === 0) {
    wrap.append(e('div', { class: 'empty' }, ['No data yet.']));
    return wrap;
  }

  const sum = (k: 'input' | 'output' | 'cache_create' | 'cache_read' | 'cost') =>
    d.byModel.reduce((n, r) => n + (r[k] ?? 0), 0);
  // The share of the total only means something with more than one model.
  const totalCost = d.byModel.length > 1 ? sum('cost') : 0;
  for (const row of d.byModel) {
    const model = row.model ?? 'unknown';
    wrap.append(modelCard(shortModel(model), model, row, totalCost, row.model));
  }
  wrap.append(e('div', { class: 'note' }, [
    'Cost per kind of token is split by list rates and scaled to the model\'s recorded cost.',
  ]));
  return wrap;
}

function renderLiveBar(): void {
  const bar = document.getElementById('live-bar')!;
  if (!live || (live.inputTokens === 0 && live.outputTokens === 0 && live.cacheReadTokens === 0)) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const totalIn = live.inputTokens + live.cacheReadTokens;
  const cost = live.costUsd ?? 0;
  bar.innerHTML = `<span><span class="live-dot"></span>Live session</span>
    <span>${fmtT(totalIn)} in · ${fmtT(live.outputTokens)} out · ${fmtC(cost)}</span>`;
}

// ── Event handling ────────────────────────────────────────────────────────────

document.querySelectorAll<HTMLButtonElement>('.tab').forEach(btn => {
  btn.addEventListener('click', () => selectTab(btn.dataset['tab'] ?? 'today'));
});

document.getElementById('refresh-btn')?.addEventListener('click', () => {
  vscodeApi.postMessage({ type: 'refresh' });
});

type PanelMessage =
  | { type: 'dashboard'; data: DashboardData }
  | { type: 'live'; counts: LiveCounts }
  | ({ type: 'detail' } & DetailMessage)
  | { type: 'sessions'; rows: SessionListRow[] }
  | { type: 'showSession' };

window.addEventListener('message', (event: MessageEvent<PanelMessage>) => {
  const msg = event.data;
  if (msg.type === 'dashboard') {
    dashboard = msg.data;
    saveState();
    // The Session tab doesn't use this data; don't disturb it
    if (activeTab !== 'session') render();
  } else if (msg.type === 'live') {
    live = msg.counts;
    saveState();
    renderLiveBar();
  } else if (msg.type === 'detail') {
    sessionTab.setDetail(msg);
  } else if (msg.type === 'sessions') {
    sessionTab.setSessions(msg.rows);
  } else if (msg.type === 'showSession') {
    sessionTab.state.view = { kind: 'live' };
    selectTab('session');
  }
});

// Initial paint from saved state (or "Loading…"), then ask for data.
document.querySelectorAll<HTMLButtonElement>('.tab').forEach(t =>
  t.classList.toggle('active', t.dataset['tab'] === activeTab));
render();
vscodeApi.postMessage({ type: 'ready' });
announceView();
