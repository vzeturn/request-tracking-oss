-- ADR 0029 (RT-0171): the hub's AI checks deliveries against their acceptance criteria with evidence, and proposes
-- upgrades of itself and of the projects it serves as ordinary requests waiting for the owner.

-- Where a request came from: '' = a person (or the agent on the owner's word); 'ai_self' = proposed by the hub's
-- self-improvement loop. Auto-approval must never approve an 'ai_self' request. `origin_key` is the normalised
-- title the loop dedupes on.
ALTER TABLE requests ADD COLUMN origin TEXT NOT NULL DEFAULT '';
ALTER TABLE requests ADD COLUMN origin_key TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_requests_origin ON requests (origin, project_id);

-- Why an ops run did not finish ('needs_code' / 'needs_owner' text) and the console tools it wanted but did not have,
-- as a JSON list: signals for the weekly self-improvement loop.
ALTER TABLE ops_runs ADD COLUMN note TEXT NOT NULL DEFAULT '';
ALTER TABLE ops_runs ADD COLUMN missing_tools TEXT NOT NULL DEFAULT '[]';

-- One AI acceptance check per delivery (a request delivered again is checked again). 'running' while the model is
-- asked, then its verdict, or 'failed' when no verdict came back. Cost per row.
CREATE TABLE accept_checks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id   INTEGER NOT NULL REFERENCES requests (id),
  delivered_at TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'pass', 'missing_evidence', 'fail', 'failed')),
  model        TEXT NOT NULL DEFAULT '',
  cost_usd     REAL NOT NULL DEFAULT 0,
  summary      TEXT NOT NULL DEFAULT '',
  missing_tools TEXT NOT NULL DEFAULT '[]',
  created_at   TEXT NOT NULL,
  finished_at  TEXT
);
CREATE UNIQUE INDEX accept_checks_delivery ON accept_checks (request_id, delivered_at);
CREATE INDEX accept_checks_created ON accept_checks (created_at);

-- AI usage kinds "accept" (acceptance check) and "improve" (weekly self-improvement): the CHECK list is part of the
-- table, so it is rebuilt.
CREATE TABLE ai_usage_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL CHECK (kind IN ('triage', 'intake', 'brief', 'ops', 'accept', 'improve')),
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
