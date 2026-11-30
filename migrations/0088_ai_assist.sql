-- AI usage kind "assist" (RT-0600, ADR 0092): side jobs cloud sessions hand to the hub AI through ai_assist.
-- The CHECK list is part of the table, so it is rebuilt (same columns, rows and index as 0074).
CREATE TABLE ai_usage_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL CHECK (kind IN ('triage', 'intake', 'brief', 'ops', 'accept', 'improve', 'customer', 'health', 'lesson', 'assist')),
  model          TEXT NOT NULL,
  fresh_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_read     INTEGER NOT NULL DEFAULT 0,
  cache_write    INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  cost_usd       REAL NOT NULL DEFAULT 0,
  list_cost_usd  REAL NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);
INSERT INTO ai_usage_new SELECT id, kind, model, fresh_tokens, cache_read, cache_write, output_tokens, cost_usd, list_cost_usd, created_at FROM ai_usage;
DROP TABLE ai_usage;
ALTER TABLE ai_usage_new RENAME TO ai_usage;
CREATE INDEX ai_usage_created ON ai_usage (created_at, kind);
