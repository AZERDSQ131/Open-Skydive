import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';

let _db: DatabaseSync | null = null;
const stmtCache = new Map<string, StatementSync>();

export function initDb(path: string): DatabaseSync {
  if (_db) return _db;
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA mmap_size = 268435456;
    PRAGMA cache_size = -65536;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);
  db.exec(SCHEMA);
  _db = db;
  return db;
}

export function closeDb(): void {
  if (_db) {
    stmtCache.clear();
    try {
      _db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {}
    _db.close();
    _db = null;
  }
}

export function getDb(): DatabaseSync {
  if (!_db) throw new Error('db not initialised');
  return _db;
}

function prep(sql: string): StatementSync {
  let st = stmtCache.get(sql);
  if (!st) {
    if (stmtCache.size > 2000) stmtCache.clear();
    st = getDb().prepare(sql);
    stmtCache.set(sql, st);
  }
  return st;
}

export function dbGet<T = any>(sql: string, ...params: any[]): T | undefined {
  return prep(sql).get(...params) as T | undefined;
}

export function dbAll<T = any>(sql: string, ...params: any[]): T[] {
  return prep(sql).all(...params) as T[];
}

export function dbRun(sql: string, ...params: any[]): { changes: number; lastInsertRowid: number } {
  const r = prep(sql).run(...params);
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
}

export function dbExec(sql: string): void {
  getDb().exec(sql);
}

let txDepth = 0;
/** Synchronous transaction helper (re-entrant via SAVEPOINT). */
export function tx<T>(fn: () => T): T {
  const db = getDb();
  if (txDepth === 0) {
    db.exec('BEGIN IMMEDIATE');
    txDepth++;
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw err;
    } finally {
      txDepth--;
    }
  }
  const sp = `sp_${txDepth}`;
  db.exec(`SAVEPOINT ${sp}`);
  txDepth++;
  try {
    const out = fn();
    db.exec(`RELEASE ${sp}`);
    return out;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO ${sp}`);
      db.exec(`RELEASE ${sp}`);
    } catch {}
    throw err;
  } finally {
    txDepth--;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  avatar TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  harness TEXT NOT NULL DEFAULT 'opencode',
  model TEXT NOT NULL DEFAULT '',
  harness_config TEXT NOT NULL DEFAULT '{}',
  permissions TEXT NOT NULL DEFAULT '[]',
  settings TEXT NOT NULL DEFAULT '{}',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'chat',
  channel TEXT NOT NULL DEFAULT 'web',
  parent_thread_id TEXT,
  routine_id TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  harness_session TEXT,
  harness_name TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  busy INTEGER NOT NULL DEFAULT 0,
  event_seq INTEGER NOT NULL DEFAULT 0,
  message_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_message_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_threads_agent ON threads(agent_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id);
CREATE INDEX IF NOT EXISTS idx_threads_routine ON threads(routine_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  agent_id TEXT,
  run_id TEXT,
  role TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  reasoning TEXT NOT NULL DEFAULT '',
  parts TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'complete',
  error TEXT,
  usage TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  UNIQUE(thread_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_run ON messages(run_id);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  message_id TEXT,
  user_message_id TEXT,
  parent_run_id TEXT,
  harness TEXT NOT NULL,
  harness_session TEXT,
  status TEXT NOT NULL,
  error TEXT,
  usage TEXT,
  model TEXT,
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  ack_at INTEGER,
  first_token_at INTEGER,
  ended_at INTEGER,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_runs_thread ON runs(thread_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_agent ON runs(agent_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

CREATE TABLE IF NOT EXISTS events (
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  run_id TEXT,
  agent_id TEXT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY(thread_id, seq)
);

CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL,
  schedule TEXT NOT NULL,
  timezone TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_thread_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_routines_next ON routines(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_routines_agent ON routines(agent_id);

CREATE TABLE IF NOT EXISTS routine_firings (
  id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL,
  thread_id TEXT,
  run_id TEXT,
  scheduled_for INTEGER,
  status TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_firings_routine ON routine_firings(routine_id, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_docs (
  agent_id TEXT NOT NULL,
  path TEXT NOT NULL,
  mtime INTEGER NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY(agent_id, path)
);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  agent_id UNINDEXED, path UNINDEXED, content,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED, thread_id UNINDEXED, agent_id UNINDEXED, content,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS secrets (
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(scope, scope_id, name)
);

CREATE TABLE IF NOT EXISTS feed (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT,
  thread_id TEXT,
  run_id TEXT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  data TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feed_ts ON feed(ts DESC);
CREATE INDEX IF NOT EXISTS idx_feed_agent ON feed(agent_id, id DESC);

CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ttft_ms_sum INTEGER NOT NULL DEFAULT 0,
  ttft_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day, agent_id)
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;
