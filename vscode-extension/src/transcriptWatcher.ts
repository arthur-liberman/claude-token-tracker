import * as fs from 'fs';
import * as vscode from 'vscode';
import { SessionUsage, sessionSideFiles, type FileState, type ModelUsage } from '../../shared/session.js';
import { SessionDetail, type DetailFile, type SessionDetailData } from '../../shared/detail.js';

export interface LiveTokenCounts {
  sessionId: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  model: string | null;     // most expensive model in the session
  turnCount: number;        // API calls counted
  models: ModelUsage[];     // per-model breakdown, most expensive first
}

function snapshot(sessionId: string, usage: SessionUsage): LiveTokenCounts {
  const t = usage.totals();
  return {
    sessionId,
    inputTokens: t.input, outputTokens: t.output,
    cacheCreateTokens: t.cacheCreate, cacheReadTokens: t.cacheRead,
    costUsd: t.cost, model: t.model, turnCount: t.calls,
    models: usage.models(),
  };
}

// Incremental reader for one JSONL file: consumes only complete lines.
class TailedFile {
  private offset = 0;
  private readonly state: FileState = { model: null };
  private readonly detailState: DetailFile;
  constructor(
    readonly path: string, readonly main: boolean,
    private readonly usage: SessionUsage, private readonly detail: SessionDetail,
  ) {
    this.detailState = detail.file(path, main);
  }

  // Feed new complete lines to the session; returns whether anything changed.
  read(): boolean {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.path, 'r');
      const size = fs.fstatSync(fd).size;
      if (size <= this.offset) return false;
      const buf = Buffer.alloc(size - this.offset);
      const read = fs.readSync(fd, buf, 0, buf.length, this.offset);
      // Claude Code may be mid-write: leave a partial last line for next time.
      const lastNl = buf.subarray(0, read).lastIndexOf(0x0a);
      if (lastNl < 0) return false;
      this.offset += lastNl + 1;
      let changed = false;
      for (const line of buf.subarray(0, lastNl).toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (this.usage.add(entry, this.state, this.main)) changed = true;
          if (this.detail.add(entry, this.detailState)) changed = true;
        } catch {}
      }
      return changed;
    } catch {
      return false;   // file may not exist yet or be locked
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  }
}

// Live usage of one session: its main transcript (watched, plus polled as a
// fallback) and its subagent / background-call logs (polled; new files are
// picked up as they appear). Same accounting as the Stop hook.
export class TranscriptWatcher implements vscode.Disposable {
  private fsWatcher: fs.FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private usage = new SessionUsage();
  private detail = new SessionDetail();
  private sessionId = '';
  private transcriptPath = '';
  private main: TailedFile | null = null;
  private side = new Map<string, TailedFile>();
  private pending = false;

  constructor(
    private readonly pollIntervalMs: number,
    private readonly onUpdate: (counts: LiveTokenCounts) => void,
  ) {}

  start(transcriptPath: string, sessionId: string): void {
    this.stop();

    this.transcriptPath = transcriptPath;
    this.sessionId = sessionId;
    this.usage = new SessionUsage();
    this.detail = new SessionDetail();
    this.main = new TailedFile(transcriptPath, true, this.usage, this.detail);
    this.side = new Map();

    // Initial read of everything; always emit so the UI switches to this
    // session even before it has any responses.
    this.readNew();
    this.onUpdate(snapshot(this.sessionId, this.usage));

    // fs.watch fires on every write to the main transcript
    try {
      this.fsWatcher = fs.watch(transcriptPath, { persistent: false }, (event) => {
        if (event === 'change' && !this.pending) {
          this.pending = true;
          // Small debounce: Claude Code streams many small writes per turn
          setTimeout(() => { this.pending = false; this.update(); }, 150);
        }
      });
    } catch {}

    // Polling: fallback for the main transcript, and the side files
    this.pollTimer = setInterval(() => this.update(), this.pollIntervalMs);
  }

  stop(): void {
    if (this.fsWatcher) { try { this.fsWatcher.close(); } catch {} this.fsWatcher = null; }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.transcriptPath = '';
    this.main = null;
  }

  // Per-prompt drill-down of the followed session, or null if there is none.
  currentDetail(): { sessionId: string; detail: SessionDetailData } | null {
    return this.main && { sessionId: this.sessionId, detail: this.detail.build(this.usage) };
  }

  dispose(): void {
    this.stop();
  }

  private update(): void {
    if (this.readNew()) this.onUpdate(snapshot(this.sessionId, this.usage));
  }

  private readNew(): boolean {
    if (!this.main) return false;
    let changed = this.main.read();
    for (const path of sessionSideFiles(this.transcriptPath)) {
      let f = this.side.get(path);
      if (!f) this.side.set(path, f = new TailedFile(path, false, this.usage, this.detail));
      if (f.read()) changed = true;
    }
    return changed;
  }
}
