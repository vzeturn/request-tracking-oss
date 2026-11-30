-- RT-1046: quality risk of a project (14-day rework rate). One row per project holds its current level; every change of
-- level is appended to project_risk_events with the score and the reason, so the owner can see when and why it moved.
CREATE TABLE IF NOT EXISTS project_risk (
  project_id TEXT PRIMARY KEY,
  level      TEXT NOT NULL DEFAULT 'normal',
  score      REAL NOT NULL DEFAULT 0,
  delivered  INTEGER NOT NULL DEFAULT 0,
  troubled   INTEGER NOT NULL DEFAULT 0,
  since      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_risk_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  from_level TEXT NOT NULL,
  to_level   TEXT NOT NULL,
  score      REAL NOT NULL,
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_risk_events ON project_risk_events (project_id, id);
