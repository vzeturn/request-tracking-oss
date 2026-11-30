-- ADR 0027: each project hands the hub its admin console (MCP) after every finished feature or fix, so the hub's ops
-- agent can settle requests that need no code. The root key is stored only encrypted (AES-GCM, Worker secret
-- OPS_VAULT_KEY) and is never read back by any API; `token_fingerprint` (last 4 hex of its SHA-256) tells versions apart.
CREATE TABLE project_ops (
  project_id        TEXT PRIMARY KEY REFERENCES projects (id),
  mcp_url           TEXT NOT NULL,
  token_cipher      TEXT NOT NULL,
  token_fingerprint TEXT NOT NULL,
  token_updated_at  TEXT NOT NULL,
  tool_policy       TEXT NOT NULL DEFAULT '{"read_tools":[],"write_tools":[],"blocked_tools":[]}',
  runbook           TEXT NOT NULL DEFAULT '',
  version           INTEGER NOT NULL DEFAULT 1,
  updated_at        TEXT NOT NULL,
  updated_by        TEXT NOT NULL
);

-- The pre-review also says whether a request can be settled through the admin console without code.
ALTER TABLE triage ADD COLUMN handling TEXT NOT NULL DEFAULT 'code';

-- One attempt of the ops agent per request: 'running' while it works, then its outcome. Cost per row, so the monthly
-- cap is a SUM.
CREATE TABLE ops_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  state       TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'done', 'needs_code', 'needs_owner', 'failed')),
  model       TEXT NOT NULL DEFAULT '',
  calls       INTEGER NOT NULL DEFAULT 0,
  cost_usd    REAL NOT NULL DEFAULT 0,
  error       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX ops_runs_request ON ops_runs (request_id);
CREATE INDEX ops_runs_created ON ops_runs (created_at);

-- AI usage kind "ops": the CHECK list is part of the table, so it is rebuilt.
CREATE TABLE ai_usage_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL CHECK (kind IN ('triage', 'intake', 'brief', 'ops')),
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
