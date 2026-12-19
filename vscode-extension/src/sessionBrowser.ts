import * as fs from 'fs';
import type { DatabaseSync } from 'node:sqlite';
import { queryRecentSessions, querySession } from './db';
import { readSessionDetail, type SessionDetailData } from '../../shared/detail.js';
import type { DetailMessage, SessionListRow, SessionSummary, SessionView } from './messages';
import type { TokenPanelProvider } from './panelProvider';
import type { TranscriptWatcher } from './transcriptWatcher';

function summarize(d: SessionDetailData): SessionSummary {
  return {
    title: d.title ?? d.prompts[0]?.text ?? '(no prompts)',
    prompts: d.prompts.length, compactions: d.compactions,
    agents: d.agentCount, agentTurns: d.agentStats.turns, stats: d.stats,
  };
}

// Serves the panel's Session tab: the followed session from the live watcher,
// other sessions by reading their transcripts on demand.
export class SessionBrowser {
  private view: SessionView | undefined;
  private request = 0;   // drops results of requests the user navigated away from
  private summaries = new Map<string, { key: string; summary: SessionSummary }>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly watcher: TranscriptWatcher,
    private readonly panel: () => TokenPanelProvider,
  ) {}

  show(view: SessionView | undefined): void {
    this.view = view;
    this.request++;
    this.refresh();
  }

  /** The followed session changed. */
  liveChanged(): void {
    if (this.view?.kind === 'live') this.pushLive();
  }

  refresh(): void {
    switch (this.view?.kind) {
      case 'live': this.pushLive(); break;
      case 'session': void this.pushSession(this.view.sessionId); break;
      case 'list': void this.pushList(); break;
    }
  }

  private pushLive(): void {
    const current = this.watcher.currentDetail();
    this.panel().pushDetail({ sessionId: current?.sessionId ?? null, live: true, detail: current?.detail });
  }

  private async pushSession(sessionId: string): Promise<void> {
    const request = ++this.request;
    const row = querySession(this.db, sessionId);
    const message: DetailMessage = { sessionId, live: false, project: row?.project_path };
    try {
      if (!row?.transcript_path) throw new Error('no transcript recorded');
      message.detail = await readSessionDetail(row.transcript_path);
    } catch {
      message.error = "This session's transcript is no longer available. Claude Code deletes old transcripts " +
        '(after 30 days by default); only its totals are kept.';
    }
    if (request === this.request) this.panel().pushDetail(message);
  }

  private async pushList(): Promise<void> {
    const request = ++this.request;
    const sources = queryRecentSessions(this.db, 25);
    const rows: SessionListRow[] = sources.map(s => ({
      sessionId: s.session_id, project: s.project_path, updated: s.last_updated_at, cost: s.cost ?? 0,
    }));

    // Show what the database knows at once, then add what needs the transcripts.
    const todo: (() => Promise<void>)[] = [];
    sources.forEach((s, i) => {
      let key: string;
      try {
        const st = fs.statSync(s.transcript_path ?? '');
        key = `${st.mtimeMs}:${st.size}`;
      } catch {
        rows[i].missing = true;
        return;
      }
      const cached = this.summaries.get(s.session_id);
      if (cached) rows[i].summary = cached.summary;
      if (cached?.key === key) return;
      todo.push(async () => {
        try {
          const summary = summarize(await readSessionDetail(s.transcript_path!));
          this.summaries.set(s.session_id, { key, summary });
          rows[i].summary = summary;
        } catch { rows[i].missing = true; }
      });
    });
    this.panel().pushSessions(rows);
    for (const load of todo) {
      await load();
      if (request !== this.request) return;
      this.panel().pushSessions(rows);
    }
  }
}
