-- RT-1050 slice E (ADR 0137): UI check runs (screenshots x viewport x colour scheme, pixel diff, AI vision, axe, Web Vitals)
-- and the stored baselines they are compared with.
CREATE TABLE ui_check_runs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id      TEXT NOT NULL,
  name            TEXT NOT NULL,
  url             TEXT NOT NULL,
  request_id      INTEGER,
  verdict         TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'incomplete')),
  parts           TEXT NOT NULL,
  shots           INTEGER NOT NULL,
  vision_cost_usd REAL NOT NULL DEFAULT 0,
  report          TEXT NOT NULL,
  actor           TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX idx_ui_check_runs_project ON ui_check_runs (project_id, id DESC);

CREATE TABLE ui_baselines (
  project_id TEXT NOT NULL,
  page       TEXT NOT NULL,
  viewport   TEXT NOT NULL CHECK (viewport IN ('mobile', 'tablet', 'desktop')),
  scheme     TEXT NOT NULL CHECK (scheme IN ('light', 'dark')),
  r2_key     TEXT NOT NULL,
  sha256     TEXT NOT NULL,
  width      INTEGER NOT NULL,
  height     INTEGER NOT NULL,
  reason     TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, page, viewport, scheme)
);
