// Messages between the extension and the panel's Session tab (types only, so the
// webview can import them too).

import type { SessionDetailData, Stats } from '../../shared/detail.js';

/** What the panel's Session tab shows: the followed session, a chosen one, or the list. */
export type SessionView = { kind: 'live' } | { kind: 'session'; sessionId: string } | { kind: 'list' };

export interface DetailMessage {
  sessionId: string | null;
  live: boolean;
  project?: string;
  detail?: SessionDetailData;
  error?: string;
}

export interface SessionListRow {
  sessionId: string; project: string; updated: string; cost: number;
  summary?: SessionSummary;   // filled in as transcripts are read
  missing?: boolean;          // transcript deleted
}

export interface SessionSummary {
  title: string; prompts: number; compactions: number; agents: number; agentTurns: number; stats: Stats;
}
