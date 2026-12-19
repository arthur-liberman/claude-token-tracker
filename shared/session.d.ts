// Types for session.js (see that file for documentation).
export interface Tokens { input: number; output: number; cacheCreate: number; cacheRead: number; cost: number }
export interface ModelUsage extends Tokens { model: string; calls: number; source: 'counted' | 'claude-code' }
export interface FileState { model: string | null }
export class SessionUsage {
  counted: Map<string, Tokens & { calls: number }>;
  reported: Map<string, Tokens> | null;
  cwd: string | null;
  firstTimestamp: string | null;
  lastTimestamp: string | null;
  add(entry: unknown, file: FileState, main?: boolean): boolean;
  models(): ModelUsage[];
  totals(): Tokens & { calls: number; model: string | null };
}
export function sessionSideDir(transcriptPath: string): string;
export function sessionSideFiles(transcriptPath: string): string[];
export function readSessionUsage(transcriptPath: string): Promise<{ usage: SessionUsage; mainLines: number }>;
export function readEntries(filePath: string, onEntry: (entry: any) => void): Promise<number>;
