-- Lesson book (RT-0507): every reopen, AI acceptance send-back and health-check stall fix leaves one structured lesson;
-- a pattern seen on 3 requests files a fix request once. Events are read by cursor (setting lessons_cursor).
CREATE TABLE lessons (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    INTEGER NOT NULL UNIQUE,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  project_id  TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('reopen', 'sendback', 'health_fix')),
  pattern     TEXT NOT NULL,
  title       TEXT NOT NULL,
  cause       TEXT NOT NULL DEFAULT '',
  rule        TEXT NOT NULL DEFAULT '',
  target      TEXT NOT NULL DEFAULT 'rule' CHECK (target IN ('rule', 'brief', 'health_check', 'code')),
  model       TEXT NOT NULL DEFAULT '',
  cost_usd    REAL NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);
CREATE INDEX lessons_project ON lessons (project_id, id);
CREATE INDEX lessons_pattern ON lessons (project_id, pattern);

-- One row per pattern of a project: how many distinct requests hit it and the fix request filed at the threshold.
CREATE TABLE lesson_patterns (
  project_id       TEXT NOT NULL,
  pattern          TEXT NOT NULL,
  hits             INTEGER NOT NULL DEFAULT 0,
  fix_request_id   INTEGER REFERENCES requests (id),
  first_at         TEXT NOT NULL,
  last_at          TEXT NOT NULL,
  PRIMARY KEY (project_id, pattern)
);

-- AI usage kind "lesson": the CHECK list is part of the table, so it is rebuilt.
CREATE TABLE ai_usage_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL CHECK (kind IN ('triage', 'intake', 'brief', 'ops', 'accept', 'improve', 'customer', 'health', 'lesson')),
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
