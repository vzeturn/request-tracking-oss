-- One row per AI call, so prompt-cache hits and the saving are measured instead of assumed.
CREATE TABLE ai_usage (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL CHECK (kind IN ('triage', 'intake', 'brief')),
  model          TEXT NOT NULL,
  fresh_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_read     INTEGER NOT NULL DEFAULT 0,
  cache_write    INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  cost_usd       REAL NOT NULL DEFAULT 0,
  list_cost_usd  REAL NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);
CREATE INDEX ai_usage_created ON ai_usage (created_at, kind);

-- Work kind "design" (priced at twice the labor rate): the CHECK list is part of the table, so it is rebuilt.
PRAGMA defer_foreign_keys = on;
CREATE TABLE work_logs_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER REFERENCES requests (id),
  task_id     INTEGER REFERENCES tasks (id),
  project_id  TEXT NOT NULL REFERENCES projects (id),
  month       TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('labor', 'design', 'ai', 'cloud', 'service', 'other')),
  description TEXT NOT NULL,
  hours       REAL,
  amount_vnd  INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
INSERT INTO work_logs_new SELECT id, request_id, task_id, project_id, month, kind, description, hours, amount_vnd, created_by, created_at FROM work_logs;
DROP TABLE work_logs;
ALTER TABLE work_logs_new RENAME TO work_logs;
CREATE INDEX idx_work_logs_month ON work_logs (month, project_id);
CREATE INDEX idx_work_logs_request ON work_logs (request_id);
