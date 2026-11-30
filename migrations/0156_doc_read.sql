-- RT-1684 (ADR 0176): the document-reading gateway other projects call (POST /api/ai/document-read).
-- doc_read_keys: one key per project; only the SHA-256 of the full key is kept (shown once at mint), like partner_agent_keys.
-- doc_read_rate: fixed-window counters (per key per day, per key+hotel per day), one UPSERT each.
-- doc_read_usage: one row per call with tokens, cost and outcome. It never holds an image, a field value or any person data;
-- "hotel" is the caller's opaque tenant id used only for the quota.
CREATE TABLE IF NOT EXISTS doc_read_keys (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  label          TEXT NOT NULL,
  key_hash       TEXT NOT NULL UNIQUE,
  per_day        INTEGER NOT NULL,
  per_hotel_day  INTEGER NOT NULL,
  expires_at     TEXT,
  revoked_at     TEXT,
  created_by     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  last_used_at   TEXT,
  calls_total    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_doc_read_keys_project ON doc_read_keys (project_id);

CREATE TABLE IF NOT EXISTS doc_read_rate (
  key_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  count  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, bucket)
);

CREATE TABLE IF NOT EXISTS doc_read_usage (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id        TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  hotel         TEXT NOT NULL DEFAULT '',
  model         TEXT NOT NULL DEFAULT '',
  tier          TEXT NOT NULL DEFAULT '',
  escalated     INTEGER NOT NULL DEFAULT 0,
  fresh_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  outcome       TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_doc_read_usage_project ON doc_read_usage (project_id, created_at);
