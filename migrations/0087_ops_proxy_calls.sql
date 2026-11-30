-- RT-0594: every authenticated call a session makes to a project's ops console through the hub relay
-- (/mcp/ops/:project). input_digest is the sha256 of the arguments JSON; the arguments themselves are never stored.
CREATE TABLE IF NOT EXISTS ops_proxy_calls (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL,
  request_id INTEGER,
  actor TEXT NOT NULL,
  method TEXT NOT NULL,
  tool TEXT,
  outcome TEXT NOT NULL,
  duration_ms INTEGER,
  input_digest TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ops_proxy_calls_project_created ON ops_proxy_calls (project_id, created_at);
