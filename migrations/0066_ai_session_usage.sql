-- RT-0391 (ADR 0066): AI used by coding sessions, measured from Claude Code transcripts on each machine (or cloud
-- session) and pushed through POST /api/ingest/ai-usage. One row per session, Vietnam day, 8-hour slot (0, 8, 16: the
-- hour the slot starts) and model; a re-push replaces it, whichever machine pushes it (`machine` is information only).
-- The 8-hour cost rollup counts only slots that ended before its window started.
CREATE TABLE IF NOT EXISTS ai_session_usage (
  session_id       TEXT NOT NULL,
  day              TEXT NOT NULL,
  slot             INTEGER NOT NULL CHECK (slot IN (0, 8, 16)),
  model            TEXT NOT NULL,
  machine          TEXT NOT NULL,
  project_id       TEXT REFERENCES projects (id),
  input_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_read       INTEGER NOT NULL DEFAULT 0,
  cache_write_5m   INTEGER NOT NULL DEFAULT 0,
  cache_write_1h   INTEGER NOT NULL DEFAULT 0,
  output_tokens    INTEGER NOT NULL DEFAULT 0,
  attended_minutes REAL NOT NULL DEFAULT 0,
  list_cost_usd    REAL NOT NULL DEFAULT 0,
  received_at      TEXT NOT NULL,
  PRIMARY KEY (session_id, day, slot, model)
);
CREATE INDEX IF NOT EXISTS ai_session_usage_day ON ai_session_usage (day);

-- The measured coding-session AI of the month as of the run's window start, every organisation together. Shown beside
-- the logged cost, never added to logged_vnd (requests also log `ai` work; the owner decides later which one bills).
ALTER TABLE cost_runs ADD COLUMN ai_measured_vnd INTEGER NOT NULL DEFAULT 0;
