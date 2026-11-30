-- RT-0524: the value a closed request brought (ADR 0098) and the weekly report the hub writes itself.
-- request_value holds one row per closed request: the model's figures plus `method`, the calculation written out in
-- Vietnamese with every constant used, so the number can be checked by hand. Deleted when the request is reopened and
-- computed again when it closes again (computed_at < closed_at).
CREATE TABLE request_value (
  request_id            INTEGER PRIMARY KEY REFERENCES requests (id),
  model_version         INTEGER NOT NULL,
  hours_saved           REAL NOT NULL,
  incidents_avoided     REAL NOT NULL,
  revenue_protected_vnd INTEGER NOT NULL,
  method                TEXT NOT NULL,
  inputs                TEXT NOT NULL DEFAULT '',
  computed_at           TEXT NOT NULL
);

-- One report per ISO week and audience ('owner' for all projects, 'org:<org>' for a partner organisation). The unique
-- key makes a re-run of the weekly job reuse the stored report instead of writing or sending another one.
CREATE TABLE weekly_reports (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  week         TEXT NOT NULL,
  audience     TEXT NOT NULL,
  org          TEXT NOT NULL DEFAULT '',
  figures      TEXT NOT NULL,
  narrative    TEXT NOT NULL,
  prose_source TEXT NOT NULL DEFAULT 'template',
  created_at   TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  sent_at      TEXT,
  sent_via     TEXT NOT NULL DEFAULT '',
  last_error   TEXT NOT NULL DEFAULT '',
  UNIQUE (week, audience)
);
CREATE INDEX idx_weekly_reports_org ON weekly_reports (org, week);

-- AI usage kinds "report" (the weekly report's narrative) and "goal" (RT-0520 goal planning, added here so ai_usage is
-- rebuilt once): the CHECK list is part of the table, so it is rebuilt (same columns, rows and index as 0088).
CREATE TABLE ai_usage_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL CHECK (kind IN ('triage', 'intake', 'brief', 'ops', 'accept', 'improve', 'customer', 'health', 'lesson', 'assist', 'report', 'goal')),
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
