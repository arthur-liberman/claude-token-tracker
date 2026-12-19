import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { LiveTokenCounts } from './transcriptWatcher';
import { ProjectRow, DayRow, AllTimeRow, ModelRow } from './db';
import type { DetailMessage, SessionListRow, SessionView } from './messages';

export interface DashboardData {
  today: ProjectRow[];
  week: DayRow[];
  allTime: AllTimeRow | undefined;
  topProjects: ProjectRow[];
  byModel: ModelRow[];
  todayDate: string;
}

function nonce(): string {
  return randomBytes(16).toString('hex');
}

export class TokenPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'claudeTokenTracker.sidebar';
  private view?: vscode.WebviewView;
  // Last data sent, replayed when the webview (re)loads: messages posted
  // before it is ready, or while it is hidden, are dropped by the editor.
  private lastDashboard?: DashboardData;
  private lastLive?: LiveTokenCounts;

  // Set by showSession() while the webview isn't loaded yet
  private pendingShow = false;
  private ready = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    // What the Session tab is showing (undefined: nothing), so that only what
    // is on screen gets computed and sent.
    private readonly onViewChange: (view: SessionView | undefined) => void,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.ready = false;
    // Hiding the view unloads the page; it announces itself again when shown.
    const unloaded = () => {
      if (this.view !== webviewView) return;
      this.ready = false;
      this.onViewChange(undefined);
    };
    webviewView.onDidChangeVisibility(() => { if (!webviewView.visible) unloaded(); });
    webviewView.onDidDispose(() => {
      unloaded();
      if (this.view === webviewView) this.view = undefined;
    });
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    webviewView.webview.html = this.buildHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg: { type: string; view?: SessionView }) => {
      if (msg.type === 'ready') {
        this.ready = true;
        if (this.lastDashboard) void webviewView.webview.postMessage({ type: 'dashboard', data: this.lastDashboard });
        if (this.lastLive) void webviewView.webview.postMessage({ type: 'live', counts: this.lastLive });
        if (this.pendingShow) this.showSession();
        vscode.commands.executeCommand('claudeTokenTracker.refresh');
      } else if (msg.type === 'view') {
        this.onViewChange(msg.view);
      } else if (msg.type === 'refresh') {
        vscode.commands.executeCommand('claudeTokenTracker.refresh');
      }
    });
  }

  async pushDashboard(data: DashboardData): Promise<void> {
    this.lastDashboard = data;
    await this.view?.webview.postMessage({ type: 'dashboard', data });
  }

  async pushLiveUpdate(counts: LiveTokenCounts): Promise<void> {
    this.lastLive = counts;
    await this.view?.webview.postMessage({ type: 'live', counts });
  }

  /** Switch to the Session tab, on the followed session. */
  showSession(): void {
    this.pendingShow = !this.ready;
    if (this.ready) void this.view?.webview.postMessage({ type: 'showSession' });
  }

  pushDetail(message: DetailMessage): void {
    void this.view?.webview.postMessage({ type: 'detail', ...message });
  }

  pushSessions(rows: SessionListRow[]): void {
    void this.view?.webview.postMessage({ type: 'sessions', rows });
  }

  private buildHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'main.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'webview', 'style.css'),
    );
    const n = nonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none';
                 style-src ${webview.cspSource} 'unsafe-inline';
                 script-src 'nonce-${n}';">
  <link rel="stylesheet" href="${styleUri}">
</head>
<body>
  <div id="app">
    <div class="tabs" role="tablist">
      <button class="tab" data-tab="session" role="tab">Session</button>
      <button class="tab active" data-tab="today" role="tab">Today</button>
      <button class="tab" data-tab="week" role="tab">Week</button>
      <button class="tab" data-tab="alltime" role="tab">All Time</button>
      <button class="tab" data-tab="model" role="tab">By Model</button>
    </div>
    <div id="content" class="content">
      <div class="empty">Loading…</div>
    </div>
    <div id="live-bar" class="live-bar hidden"></div>
    <div class="toolbar">
      <button id="refresh-btn" class="icon-btn" title="Refresh">↻ Refresh</button>
    </div>
  </div>
  <script nonce="${n}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
