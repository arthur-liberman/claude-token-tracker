// Types for db.js (see that file for documentation).
import type { DatabaseSync } from 'node:sqlite';
import type { SessionUsage } from './session.js';

export const TRACKER_DIR: string;
export const DB_PATH: string;
export const CLAUDE_PROJECTS_DIR: string;

export type ModelSource = 'counted' | 'claude-code' | 'estimate';

export interface SessionRow {
  session_id: string; project_path: string; date: string; model: string | null;
  input_tokens: number; output_tokens: number; cache_create_tokens: number; cache_read_tokens: number;
  last_line_count: number; transcript_path: string | null;
  first_seen_at: string; last_updated_at: string; cost_usd: number | null;
}
export interface Totals { input: number; output: number; cache_create: number; cache_read: number; cost: number }
export interface ProjectRow extends Totals { project_path: string; sessions: number }
export interface DayRow extends Totals { date: string; sessions: number; projects: number }
export interface AllTimeRow extends Totals { sessions: number; projects: number }
export interface ModelRow extends Totals { model: string; sessions: number; calls: number }
export interface SessionModelRow extends Totals { model: string; calls: number; source: ModelSource }
export interface ProjectSessionRow extends Totals {
  session_id: string; date: string; model: string | null; transcript_path: string | null;
  last_updated_at: string; models: SessionModelRow[];
}

export interface RecentSessionRow {
  session_id: string; project_path: string; last_updated_at: string;
  transcript_path: string | null; cost: number | null;
}

export function openDB(path?: string): DatabaseSync;
export function writeSession(db: DatabaseSync, s: {
  sessionId: string; projectPath: string; date?: string;
  transcriptPath: string; mainLines: number; usage: SessionUsage;
}): void;
export function getSession(db: DatabaseSync, sessionId: string): SessionRow | undefined;
export function needsRebuild(db: DatabaseSync): boolean;
export function rebuildSessions(db: DatabaseSync): Promise<number>;
export function importSessions(db: DatabaseSync, projectsDir?: string): Promise<number>;
export function syncSessions(db: DatabaseSync): Promise<{ rebuilt: number; imported: number }>;
export function queryByDate(db: DatabaseSync, date: string): ProjectRow[];
export function queryRange(db: DatabaseSync, fromDate: string, toDate: string): DayRow[];
export function queryAllTime(db: DatabaseSync): AllTimeRow;
export function queryTopProjects(db: DatabaseSync, limit?: number): ProjectRow[];
export function queryAllByModel(db: DatabaseSync): ModelRow[];
export function queryByProject(db: DatabaseSync, projectPath: string): ProjectSessionRow[];
export function queryRecentSessions(db: DatabaseSync, limit?: number): RecentSessionRow[];
export function querySession(db: DatabaseSync, sessionId: string): SessionRow | undefined;
export function querySessionModels(db: DatabaseSync, sessionId: string): SessionModelRow[];
