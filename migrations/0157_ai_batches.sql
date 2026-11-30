-- RT-1689 (ADR 0177): Anthropic Message Batches for non-urgent background AI jobs (lessons first), half the token price.
-- One row per submitted batch. The 5-minute cron polls the open rows; once a batch has ended its results are handed to
-- the job that submitted it and the row is closed. A batch is readable only with the key that created it (key_slot).
-- state:   in_progress (submitted, polled) | ended (results handled) | failed (key gone; items finished as errored).
-- payload: JSON object custom_id -> {model, context}: what the job needs to finish each item.
-- Additive only: one new table and index (D1/SQLite has no lock_timeout).
CREATE TABLE IF NOT EXISTS ai_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  batch_id TEXT NOT NULL UNIQUE,
  key_slot INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'in_progress',
  items INTEGER NOT NULL,
  payload TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  polled_at TEXT,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_batches_state ON ai_batches (state, id);
