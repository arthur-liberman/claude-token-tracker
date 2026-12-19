// Types for detail.js (see that file for documentation).
import type { ModelUsage, SessionUsage, Tokens } from './session.js';

export type Grade = 'excellent' | 'good' | 'moderate' | 'high-churn';
export interface Stats {
  turns: number; toolTurns: number; toolCalls: number; reads: number;
  slicedReads: number; duplicateReads: number; rulePlanReads: number;
  gitHistory: number; broadSearches: number; builds: number;
}
export interface Call extends Tokens {
  model: string; timestamp: string | null; thinking: number;
  tools: { name: string; text: string }[];
  effort?: string | null; text?: string;
  label?: string;           // background calls: what they were for
}
export interface AgentDetail {
  id: string; depth: number; type: string; description: string;
  models: Record<string, number>;
  totals: Tokens; stats: Stats; grade: Grade; calls: Call[];
}
export interface PromptDetail {
  index: number; text: string; timestamp: string | null;
  totals: Tokens;           // including subagents and background calls
  models: (Tokens & { model: string; calls: number })[];
  stats: Stats; grade: Grade;   // main thread only
  calls: Call[]; agents: AgentDetail[]; background: Call[];
  compactions: { timestamp: string | null; trigger: string | null; preTokens: number | null }[];
  missing: { type: string; description: string; model: string | null }[];
}
export interface SessionDetailData {
  title: string | null;
  totals: Tokens & { calls: number; model: string | null };
  models: ModelUsage[];
  unloggedCost: number;
  stats: Stats; agentStats: Stats; agentCount: number; missingAgents: number; compactions: number;
  prompts: PromptDetail[];
}
export interface DetailFile { model: string | null; main: boolean; agent: unknown }
export function grade(stats: Stats): Grade;
export class SessionDetail {
  file(path: string, main: boolean): DetailFile;
  add(entry: unknown, file: DetailFile): boolean;
  build(usage: SessionUsage): SessionDetailData;
}
export function readSessionDetail(transcriptPath: string): Promise<SessionDetailData>;
