import type { DatabaseSync } from 'node:sqlite'

export const STORE_PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
`

export const STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT,
  at TEXT NOT NULL,
  payload TEXT NOT NULL,
  disposition TEXT
);
CREATE INDEX IF NOT EXISTS idx_triggers_source_at ON triggers (source, at DESC);
CREATE INDEX IF NOT EXISTS idx_triggers_source_ext ON triggers (source, external_id);

CREATE TABLE IF NOT EXISTS threads (
  key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_created_at ON threads (created_at DESC);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  ended INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_ended_updated ON tickets (ended, updated_at DESC);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  eval_id TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_thread_at ON decisions (thread_key, at DESC);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS versions (
  scope TEXT NOT NULL,
  revision INTEGER NOT NULL,
  origin TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (scope, revision)
);

CREATE TABLE IF NOT EXISTS effects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_effects_ready ON effects (state, kind, available_at, id);
CREATE INDEX IF NOT EXISTS idx_effects_coalesce ON effects (kind, key, state);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  ticket_id TEXT,
  assignment_id TEXT,
  channel_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_claim ON outbox (source, status, next_attempt_at, created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_fifo ON outbox (ticket_id, channel_key, status);
CREATE INDEX IF NOT EXISTS idx_outbox_source_channel ON outbox (source, channel_key);
CREATE INDEX IF NOT EXISTS idx_outbox_ticket_assignment ON outbox (ticket_id, assignment_id, kind);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_goals_slug ON goals (slug);
CREATE INDEX IF NOT EXISTS idx_goals_status_updated ON goals (status, updated_at DESC);
`

/**
 * Applies SQLite pragmas and ensures all store tables and indexes exist.
 */
export function initializeSchema(database: DatabaseSync): void {
  database.exec(STORE_PRAGMAS)
  database.exec(STORE_SCHEMA)
}
