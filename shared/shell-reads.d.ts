// Types for shell-reads.js (see that file for documentation).
export function stripHeredocs(command: string): string;
export function shellReads(command: string, cwd: string | null): {
  reads: { path: string; sliced: boolean }[];
  broadSearches: number;
};
