import * as vscode from 'vscode';
import * as fs from 'fs';
import { TRACKER_DIR } from './paths';
import { DatabaseSync } from 'node:sqlite';
import { openDB, queryByDate, queryRange, queryAllTime, queryTopProjects, queryAllByModel, rebuildSessions, needsRebuild, importSessions } from './db';
import { SessionIndex } from './sessionDiscovery';
import { TranscriptWatcher, LiveTokenCounts } from './transcriptWatcher';
import { ensureHookRegistered } from './hookManager';
import { TokenStatusBar } from './statusBar';
import { TokenPanelProvider, DashboardData } from './panelProvider';
import { SessionBrowser } from './sessionBrowser';

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

function weekAgoStr(): string {
  const d = new Date();
  d.setDate(d.getDate() - 6);
  return d.toISOString().slice(0, 10);
}

function queryDashboard(db: DatabaseSync): DashboardData {
  const today = todayStr();
  return {
    today: queryByDate(db, today),
    week: queryRange(db, weekAgoStr(), today),
    allTime: queryAllTime(db),
    topProjects: queryTopProjects(db, 10),
    byModel: queryAllByModel(db),
    todayDate: today,
  };
}

export function activate(context: vscode.ExtensionContext): void {
  let db: DatabaseSync;
  try {
    db = openDB();
  } catch (err) {
    vscode.window.showErrorMessage(`Claude Token Tracker: failed to open database — ${err}`);
    return;
  }

  // Register the Stop hook so the DB is updated after every Claude Code turn.
  // It stays registered when windows close (Claude Code also runs outside the
  // editor); the uninstall script removes it.
  let hookResult: string;
  try {
    hookResult = ensureHookRegistered(context.extension.id, context.extensionPath);
  } catch (err) {
    hookResult = `failed: ${err}`;
  }
  if (hookResult === 'unreadable') {
    void vscode.window.showWarningMessage(
      'Claude Token Tracker: ~/.claude/settings.json could not be parsed, so the usage hook was not registered. ' +
      'Fix the file and reload the window.');
  }

  const config = vscode.workspace.getConfiguration('claudeTokenTracker');
  const statusBar = new TokenStatusBar();
  context.subscriptions.push(statusBar);

  const panelProvider = new TokenPanelProvider(context.extensionUri, view => browser.show(view));
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(TokenPanelProvider.viewType, panelProvider),
  );

  let lastLive: LiveTokenCounts | null = null;

  const watcher = new TranscriptWatcher(
    config.get<number>('pollIntervalMs', 2000),
    (counts) => {
      lastLive = counts;
      statusBar.update(counts, config.get<string>('statusBarFormat', 'both'));
      panelProvider.pushLiveUpdate(counts);
      browser.liveChanged();
    },
  );
  const browser: SessionBrowser = new SessionBrowser(db, watcher, () => panelProvider);
  context.subscriptions.push(watcher);

  const log = vscode.window.createOutputChannel('Claude Token Tracker', { log: true });
  context.subscriptions.push(log);
  log.info(`Stop hook: ${hookResult}`);
  // Debug-level dump of Cursor's tab state; set the output channel's log level
  // to Debug to see it. Skipped entirely otherwise.
  let lastDiag = '';
  function diag(): void {
    if (log.logLevel > vscode.LogLevel.Debug) return;
    const describe = (t: vscode.Tab) => {
      const i = t.input as { viewType?: string; uri?: vscode.Uri } | undefined;
      const kind = i?.viewType ? `webview:${i.viewType}` : i?.uri ? `file` : (i ? i.constructor?.name : 'none');
      return `${t.isActive ? '*' : ' '}${JSON.stringify(t.label)} [${kind}]`;
    };
    const groups = vscode.window.tabGroups.all.map((g, n) =>
      `group${n}${g.isActive ? '(active)' : ''}: ${g.tabs.map(describe).join(', ')}`).join(' | ');
    const line = `${groups} || following=${currentTranscript ?? 'none'}`;
    if (line !== lastDiag) { lastDiag = line; log.debug(line); }
  }

  let currentTranscript: string | null = null;
  let lastClaudeTabLabel: string | null = null;

  function isClaudeTab(tab: vscode.Tab | undefined): boolean {
    return !!tab && tab.input instanceof vscode.TabInputWebview && tab.input.viewType.includes('claudeVSCodePanel');
  }

  // Label of the Claude Code tab the user is looking at. Cursor keeps its own
  // "New Agent" group reported as the active group, so activeTabGroup alone is
  // not reliable: track the Claude tab that most recently became active within
  // its own group (onDidChangeTabs), and fall back to scanning all groups.
  function noteActiveClaudeTabs(tabs: readonly vscode.Tab[]): void {
    for (const t of tabs) if (isClaudeTab(t) && t.isActive) lastClaudeTabLabel = t.label;
  }

  function currentClaudeTabLabel(): string | null {
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (isClaudeTab(active)) return (lastClaudeTabLabel = active!.label);

    const groupActiveClaude = vscode.window.tabGroups.all
      .map(g => g.activeTab)
      .filter((t): t is vscode.Tab => isClaudeTab(t));
    if (lastClaudeTabLabel && groupActiveClaude.some(t => t.label === lastClaudeTabLabel)) {
      return lastClaudeTabLabel;
    }
    lastClaudeTabLabel = groupActiveClaude[0]?.label ?? null;
    return lastClaudeTabLabel;
  }

  // Index of the current workspace's transcripts, kept up to date by fs.watch.
  let index: SessionIndex | null = null;
  function rebuildIndex(): void {
    index?.dispose();
    const folder = vscode.workspace.workspaceFolders?.[0];
    index = folder ? new SessionIndex(folder.uri.fsPath, () => refreshSession()) : null;
  }
  context.subscriptions.push({ dispose: () => index?.dispose() });

  // Follow the focused Claude Code tab's session; if it can't be identified
  // (no Claude tab, sidebar view, or a brand-new untitled session), fall back
  // to the transcript in this workspace that was written most recently.
  function refreshSession(): void {
    if (!index) {
      if (currentTranscript) { watcher.stop(); currentTranscript = null; }
      return;
    }
    const label = currentClaudeTabLabel();
    const session = (label ? index.findByTabLabel(label) : null) ?? index.mostRecent();
    if (!session) {
      if (currentTranscript) { watcher.stop(); currentTranscript = null; }
      return;
    }
    if (session.transcriptPath !== currentTranscript) {
      currentTranscript = session.transcriptPath;
      watcher.start(session.transcriptPath, session.sessionId);
    }
    diag();
  }

  function refreshPanel(): void {
    const data = queryDashboard(db);
    panelProvider.pushDashboard(data);
    // Carry live counts forward if we have them
    if (lastLive) {
      statusBar.update(lastLive, config.get<string>('statusBarFormat', 'both'));
    }
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      currentTranscript = null;
      rebuildIndex();
      refreshSession();
      refreshPanel();
    }),
    vscode.window.tabGroups.onDidChangeTabs(e => {
      // Ignore churn on other tabs (e.g. dirty-state toggles while typing).
      const touched = [...e.opened, ...e.closed, ...e.changed];
      if (!touched.some(isClaudeTab)) return;
      noteActiveClaudeTabs([...e.opened, ...e.changed]);
      refreshSession();
    }),
    vscode.window.tabGroups.onDidChangeTabGroups(() => refreshSession()),
    vscode.commands.registerCommand('claudeTokenTracker.refresh', () => { refreshPanel(); browser.refresh(); }),
    vscode.commands.registerCommand('claudeTokenTracker.openPanel', () => {
      vscode.commands.executeCommand('claudeTokenTracker.sidebar.focus');
    }),
    vscode.commands.registerCommand('claudeTokenTracker.showResponses', async () => {
      panelProvider.showSession();
      await vscode.commands.executeCommand('claudeTokenTracker.sidebar.focus');
    }),
    { dispose: () => { try { db.close(); } catch {} } },
  );

  // Background upkeep (reads transcripts, so it runs async):
  // - rebuild sessions recorded by older versions (per-model usage, costs)
  // - import sessions in ~/.claude/projects that aren't tracked yet, e.g.
  //   from before the extension was installed (at startup, then every ~5 min)
  let syncing = false;
  let syncTicks = 0;
  function maybeSync(): void {
    const importNow = syncTicks++ % 10 === 0;
    if (syncing || (!importNow && !needsRebuild(db))) return;
    syncing = true;
    (async () => {
      const rebuilt = await rebuildSessions(db);
      const imported = importNow ? await importSessions(db) : 0;
      if (rebuilt) log.info(`Rebuilt ${rebuilt} session(s) recorded by an older version`);
      if (imported) log.info(`Imported ${imported} untracked session(s) from ~/.claude/projects`);
      if (rebuilt || imported) refreshPanel();
    })()
      .catch(err => log.warn(`Session sync failed: ${err}`))
      .finally(() => { syncing = false; });
  }

  // Initial load
  rebuildIndex();
  refreshSession();
  refreshPanel();
  maybeSync();


  // Refresh the panel soon after the Stop hook writes to the DB (after every turn)
  let dbDebounce: ReturnType<typeof setTimeout> | null = null;
  try {
    const dbWatcher = fs.watch(TRACKER_DIR, { persistent: false }, () => {
      if (dbDebounce) clearTimeout(dbDebounce);
      dbDebounce = setTimeout(() => { dbDebounce = null; refreshPanel(); }, 500);
    });
    context.subscriptions.push({ dispose: () => { dbWatcher.close(); if (dbDebounce) clearTimeout(dbDebounce); } });
  } catch {}

  // Fallback in case fs.watch misses events: relist transcripts, re-pick the
  // session and reread the DB every 30s.
  const dbPollTimer = setInterval(() => {
    index?.rescan();
    refreshSession();
    refreshPanel();
    maybeSync();
  }, 30_000);
  context.subscriptions.push({ dispose: () => clearInterval(dbPollTimer) });
}

export function deactivate(): void {}
