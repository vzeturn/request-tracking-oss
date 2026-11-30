-- Request Tracking: initial schema (Cloudflare D1 / SQLite). Timestamps are ISO-8601 UTC text.
PRAGMA foreign_keys = ON;

CREATE TABLE users (
  email      TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  org        TEXT NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'partner', 'viewer')),
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE projects (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  org             TEXT NOT NULL DEFAULT 'acme',
  description     TEXT NOT NULL DEFAULT '',
  repo_path       TEXT,
  cost_project_id TEXT,
  active          INTEGER NOT NULL DEFAULT 1,
  sort            INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL
);

CREATE TABLE requests (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id          TEXT NOT NULL REFERENCES projects (id),
  type                TEXT NOT NULL,
  title               TEXT NOT NULL,
  priority            TEXT NOT NULL,
  severity            TEXT,
  description         TEXT NOT NULL,
  business_reason     TEXT NOT NULL DEFAULT '',
  current_behavior    TEXT NOT NULL DEFAULT '',
  expected_behavior   TEXT NOT NULL DEFAULT '',
  steps_to_reproduce  TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  location            TEXT NOT NULL DEFAULT '',
  environment         TEXT NOT NULL DEFAULT '',
  affected_scope      TEXT NOT NULL DEFAULT '',
  desired_date        TEXT,
  status              TEXT NOT NULL DEFAULT 'submitted',
  resume_status       TEXT,
  requester_email     TEXT NOT NULL,
  requester_name      TEXT NOT NULL,
  estimate_hours      REAL,
  estimate_cost_vnd   INTEGER,
  planned_date        TEXT,
  solution            TEXT NOT NULL DEFAULT '',
  result              TEXT NOT NULL DEFAULT '',
  decided_by          TEXT,
  decided_at          TEXT,
  decision_note       TEXT NOT NULL DEFAULT '',
  started_at          TEXT,
  delivered_at        TEXT,
  closed_at           TEXT,
  discord_message_id  TEXT,
  discord_thread_id   TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX idx_requests_status ON requests (status, updated_at);
CREATE INDEX idx_requests_project ON requests (project_id, status);

CREATE TABLE comments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  author      TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  body        TEXT NOT NULL,
  internal    INTEGER NOT NULL DEFAULT 0,
  source      TEXT NOT NULL DEFAULT 'web',
  kind        TEXT NOT NULL DEFAULT 'comment',
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_comments_request ON comments (request_id, id);

CREATE TABLE tasks (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id     INTEGER NOT NULL REFERENCES requests (id),
  title          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done', 'cancelled')),
  estimate_hours REAL,
  note           TEXT NOT NULL DEFAULT '',
  created_by     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX idx_tasks_request ON tasks (request_id, id);

-- Append-only audit trail of every change to a request.
CREATE TABLE events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES requests (id),
  actor      TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  kind       TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_events_request ON events (request_id, id);

CREATE TABLE attachments (
  id           TEXT PRIMARY KEY,
  request_id   INTEGER NOT NULL REFERENCES requests (id),
  -- Set when the file was sent with a comment or a reply to a question; NULL = part of the request itself.
  comment_id   INTEGER REFERENCES comments (id),
  -- 1 while a file uploaded for a comment waits for that comment to be posted.
  draft        INTEGER NOT NULL DEFAULT 0,
  filename     TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size         INTEGER NOT NULL,
  r2_key       TEXT NOT NULL,
  uploaded_by  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX idx_attachments_request ON attachments (request_id);

-- Work and cost recorded against a request (or a project) as it is done.
CREATE TABLE work_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER REFERENCES requests (id),
  task_id     INTEGER REFERENCES tasks (id),
  project_id  TEXT NOT NULL REFERENCES projects (id),
  month       TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('labor', 'ai', 'cloud', 'service', 'other')),
  description TEXT NOT NULL,
  hours       REAL,
  amount_vnd  INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_work_logs_month ON work_logs (month, project_id);
CREATE INDEX idx_work_logs_request ON work_logs (request_id);

-- The monthly statement pushed by the SR Cost Calculator; one row per month, replaced on each push.
CREATE TABLE cost_statements (
  month        TEXT PRIMARY KEY,
  payload      TEXT NOT NULL,
  total_vnd    INTEGER NOT NULL,
  closed       INTEGER NOT NULL DEFAULT 0,
  generated_at TEXT NOT NULL,
  received_at  TEXT NOT NULL
);
