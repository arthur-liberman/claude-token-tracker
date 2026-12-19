// SQLite storage shared by the CLI (src/) and the VSCode extension.
// Database: ~/.claude/token-tracker/usage.db
//
//   sessions        one row per Claude Code session: totals over all models,
//                   the most expensive model as its label, project and date.
//   session_models  per-session, per-model usage (see shared/session.js).
//
// The Stop hook recomputes a session from its files after every turn and
// replaces both. Sessions recorded by older versions have no session_models
// rows; rebuildSessions() fills them in.

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { estimateCost } from './pricing.js';
import { readSessionUsage } from './session.js';

export const TRACKER_DIR = join(homedir(), '.claude', 'token-tracker');
export const CLAUDE_PROJECTS_DIR = join(homedir(), '.claude', 'projects');
export const DB_PATH = join(TRACKER_DIR, 'usage.db');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    session_id          TEXT PRIMARY KEY,
    project_path        TEXT NOT NULL,
    date                TEXT NOT NULL,
    model               TEXT,
    input_tokens        INTEGER DEFAULT 0,
    output_tokens       INTEGER DEFAULT 0,
    cache_create_tokens INTEGER DEFAULT 0,
    cache_read_tokens   INTEGER DEFAULT 0,
    last_line_count     INTEGER DEFAULT 0,
    transcript_path     TEXT,
    first_seen_at       TEXT NOT NULL,
    last_updated_at     TEXT NOT NULL,
    cost_usd            REAL
  );
  CREATE INDEX IF NOT EXISTS idx_date    ON sessions(date);
  CREATE INDEX IF NOT EXISTS idx_project ON sessions(project_path);
  CREATE INDEX IF NOT EXISTS idx_model   ON sessions(model);

  -- source: 'counted' (every API call found in the session's files),
  -- 'claude-code' (Claude Code's own running totals, when higher) or
  -- 'estimate' (old session whose transcript is gone: stored totals only).
  CREATE TABLE IF NOT EXISTS session_models (
    session_id          TEXT NOT NULL,
    model               TEXT NOT NULL,
    input_tokens        INTEGER NOT NULL DEFAULT 0,
    output_tokens       INTEGER NOT NULL DEFAULT 0,
    cache_create_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
    cost_usd            REAL NOT NULL DEFAULT 0,
    calls               INTEGER NOT NULL DEFAULT 0,
    source              TEXT NOT NULL,
    PRIMARY KEY (session_id, model)
  );

  -- Transcripts importSessions() found no API calls in, by size, so they
  -- aren't re-read until they change.
  CREATE TABLE IF NOT EXISTS import_skipped (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL
  );
`;

export function openDB(path = DB_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  // Migrate databases created by older versions
  try { db.exec('ALTER TABLE sessions ADD COLUMN transcript_path TEXT'); } catch {}
  try { db.exec('ALTER TABLE sessions ADD COLUMN cost_usd REAL'); } catch {}
  return db;
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (err) { db.exec('ROLLBACK'); throw err; }
}

function replaceModels(db, sessionId, models) {
  db.prepare('DELETE FROM session_models WHERE session_id = ?').run(sessionId);
  const insert = db.prepare(`
    INSERT INTO session_models
      (session_id, model, input_tokens, output_tokens, cache_create_tokens,
       cache_read_tokens, cost_usd, calls, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const m of models) {
    insert.run(sessionId, m.model, m.input, m.output, m.cacheCreate, m.cacheRead, m.cost, m.calls, m.source);
  }
}

/**
 * Store a session recomputed from its files (replaces earlier totals).
 * @param {DatabaseSync} db
 * @param {{ sessionId: string, projectPath: string, date?: string,
 *           transcriptPath: string, mainLines: number,
 *           usage: import('./session.js').SessionUsage }} s
 *        date: omit to keep the stored date (e.g. when rebuilding old sessions)
 *        firstSeenAt / lastUpdatedAt: default now (set from the transcript on import)
 */
function upsertSession(db, s) {
  const t = s.usage.totals();
  const now = new Date().toISOString();
  const lastUpdated = s.lastUpdatedAt ?? now;
  db.prepare(`
    INSERT INTO sessions
      (session_id, project_path, date, model,
       input_tokens, output_tokens, cache_create_tokens, cache_read_tokens, cost_usd,
       last_line_count, transcript_path, first_seen_at, last_updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      date                = COALESCE(?, date),
      model               = COALESCE(excluded.model, model),
      input_tokens        = excluded.input_tokens,
      output_tokens       = excluded.output_tokens,
      cache_create_tokens = excluded.cache_create_tokens,
      cache_read_tokens   = excluded.cache_read_tokens,
      cost_usd            = excluded.cost_usd,
      last_line_count     = excluded.last_line_count,
      transcript_path     = excluded.transcript_path,
      last_updated_at     = excluded.last_updated_at
  `).run(
    s.sessionId, s.projectPath, s.date ?? now.slice(0, 10), t.model,
    t.input, t.output, t.cacheCreate, t.cacheRead, t.cost,
    s.mainLines, s.transcriptPath, s.firstSeenAt ?? now, lastUpdated,
    s.date ?? null,
  );
  replaceModels(db, s.sessionId, s.usage.models());
}

/** Store a session recomputed by the Stop hook. */
export function writeSession(db, s) {
  transaction(db, () => upsertSession(db, s));
}

export function getSession(db, sessionId) {
  return db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
}

const UNBUILT = 'SELECT s.* FROM sessions s WHERE NOT EXISTS (SELECT 1 FROM session_models m WHERE m.session_id = s.session_id)';

export function needsRebuild(db) {
  return !!db.prepare(UNBUILT + ' LIMIT 1').get();
}

/**
 * Fill in per-model usage for sessions recorded by older versions: recompute
 * them from their files when the transcript still exists, otherwise keep the
 * stored totals as one 'estimate' row for the stored model.
 * @returns {Promise<number>} sessions updated
 */
export async function rebuildSessions(db) {
  const rows = db.prepare(UNBUILT).all();
  let updated = 0;
  for (const r of rows) {
    let read = null;
    if (r.transcript_path && existsSync(r.transcript_path)) {
      try { read = await readSessionUsage(r.transcript_path); } catch {}
    }
    // Skip if the hook wrote this session while its files were being read.
    const done = transaction(db, () => {
      if (db.prepare('SELECT 1 FROM session_models WHERE session_id = ?').get(r.session_id)) return false;
      if (read && read.usage.models().length) {
        upsertSession(db, {
          sessionId: r.session_id,
          projectPath: r.project_path,
          transcriptPath: r.transcript_path,
          mainLines: read.mainLines,
          usage: read.usage,
        });
      } else {
        const cost = r.cost_usd ?? estimateCost(
          r.model, r.input_tokens, r.output_tokens, r.cache_create_tokens, r.cache_read_tokens);
        db.prepare('UPDATE sessions SET cost_usd = ? WHERE session_id = ?').run(cost, r.session_id);
        replaceModels(db, r.session_id, [{
          model: r.model ?? 'unknown',
          input: r.input_tokens, output: r.output_tokens,
          cacheCreate: r.cache_create_tokens, cacheRead: r.cache_read_tokens,
          cost, calls: 0, source: 'estimate',
        }]);
      }
      return true;
    });
    if (done) updated++;
  }
  return updated;
}

/**
 * Import sessions that have a transcript in ~/.claude/projects but no row yet:
 * sessions from before the tracker was installed, or run while its hook
 * wasn't registered. Dated by their last activity. Claude Code deletes old
 * transcripts (cleanupPeriodDays, 30 days by default), so only those still
 * on disk can be imported.
 * @returns {Promise<number>} sessions imported
 */
export async function importSessions(db, projectsDir = CLAUDE_PROJECTS_DIR) {
  const known = new Set(db.prepare('SELECT session_id FROM sessions').all().map(r => r.session_id));
  const skipped = new Map(db.prepare('SELECT path, size FROM import_skipped').all().map(r => [r.path, r.size]));
  const skip = db.prepare('INSERT OR REPLACE INTO import_skipped (path, size) VALUES (?, ?)');

  let projects;
  try { projects = readdirSync(projectsDir); } catch { return 0; }

  let imported = 0;
  for (const dir of projects) {
    let files;
    try { files = readdirSync(join(projectsDir, dir)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const sessionId = f.slice(0, -'.jsonl'.length);
      if (known.has(sessionId)) continue;
      const path = join(projectsDir, dir, f);
      let size;
      try { size = statSync(path).size; } catch { continue; }
      if (skipped.get(path) === size) continue;

      let read;
      try { read = await readSessionUsage(path); } catch { continue; }
      const { usage } = read;
      if (usage.models().length === 0) { skip.run(path, size); continue; }

      let last = usage.lastTimestamp;
      if (!last) { try { last = statSync(path).mtime.toISOString(); } catch { last = new Date().toISOString(); } }
      const done = transaction(db, () => {
        if (getSession(db, sessionId)) return false;   // the hook got there first
        upsertSession(db, {
          sessionId,
          projectPath: usage.cwd ?? dir,
          date: last.slice(0, 10),
          transcriptPath: path,
          mainLines: read.mainLines,
          usage,
          firstSeenAt: usage.firstTimestamp ?? last,
          lastUpdatedAt: last,
        });
        return true;
      });
      if (done) imported++;
    }
  }
  return imported;
}

/** Rebuild sessions from older versions, then import untracked ones. */
export async function syncSessions(db) {
  return { rebuilt: await rebuildSessions(db), imported: await importSessions(db) };
}

// ── Queries ──────────────────────────────────────────────────────────────────

const TOTALS = `
  COALESCE(SUM(input_tokens), 0)        AS input,
  COALESCE(SUM(output_tokens), 0)       AS output,
  COALESCE(SUM(cache_create_tokens), 0) AS cache_create,
  COALESCE(SUM(cache_read_tokens), 0)   AS cache_read,
  COALESCE(SUM(cost_usd), 0)            AS cost`;

export function queryByDate(db, date) {
  return db.prepare(`
    SELECT project_path, ${TOTALS}, COUNT(*) AS sessions
    FROM sessions WHERE date = ?
    GROUP BY project_path ORDER BY cost DESC
  `).all(date);
}

export function queryRange(db, fromDate, toDate) {
  return db.prepare(`
    SELECT date, ${TOTALS}, COUNT(*) AS sessions, COUNT(DISTINCT project_path) AS projects
    FROM sessions WHERE date BETWEEN ? AND ?
    GROUP BY date ORDER BY date DESC
  `).all(fromDate, toDate);
}

export function queryAllTime(db) {
  return db.prepare(`
    SELECT ${TOTALS}, COUNT(*) AS sessions, COUNT(DISTINCT project_path) AS projects
    FROM sessions
  `).get();
}

export function queryTopProjects(db, limit = 10) {
  return db.prepare(`
    SELECT project_path, ${TOTALS}, COUNT(*) AS sessions
    FROM sessions
    GROUP BY project_path ORDER BY cost DESC LIMIT ?
  `).all(limit);
}

/** All-time usage per model, across every session that used it. */
export function queryAllByModel(db) {
  return db.prepare(`
    SELECT model, ${TOTALS}, COUNT(DISTINCT session_id) AS sessions,
           COALESCE(SUM(calls), 0) AS calls
    FROM session_models
    GROUP BY model ORDER BY cost DESC
  `).all();
}

/** Latest 50 sessions of a project, each with a `models` list (most expensive first). */
export function queryByProject(db, projectPath) {
  const rows = db.prepare(`
    SELECT session_id, date,
           input_tokens AS input, output_tokens AS output,
           cache_create_tokens AS cache_create, cache_read_tokens AS cache_read,
           cost_usd AS cost, model, transcript_path, last_updated_at
    FROM sessions WHERE project_path = ?
    ORDER BY last_updated_at DESC LIMIT 50
  `).all(projectPath);
  return rows.map(r => ({ ...r, models: querySessionModels(db, r.session_id) }));
}

/** Most recently active sessions across all projects. */
export function queryRecentSessions(db, limit = 20) {
  return db.prepare(`
    SELECT session_id, project_path, last_updated_at, transcript_path, cost_usd AS cost
    FROM sessions ORDER BY last_updated_at DESC LIMIT ?
  `).all(limit);
}

export function querySession(db, sessionId) {
  return db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
}

/** Per-model usage of one session, most expensive first. */
export function querySessionModels(db, sessionId) {
  return db.prepare(`
    SELECT model, input_tokens AS input, output_tokens AS output,
           cache_create_tokens AS cache_create, cache_read_tokens AS cache_read,
           cost_usd AS cost, calls, source
    FROM session_models WHERE session_id = ?
    ORDER BY cost_usd DESC
  `).all(sessionId);
}
