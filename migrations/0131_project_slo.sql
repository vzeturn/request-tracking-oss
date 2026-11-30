-- RT-1167: per-project SLO and weekly error budget (ADR 0143). Targets per active project, one sample per synthetic probe
-- run or log sweep, and the projects whose budget of the current week is spent (feature work of those is not dispatched).
CREATE TABLE IF NOT EXISTS project_slo (
  project_id   TEXT PRIMARY KEY REFERENCES projects (id),
  availability REAL NOT NULL DEFAULT 0.995 CHECK (availability > 0 AND availability < 1),
  p95_ms       INTEGER NOT NULL DEFAULT 1500 CHECK (p95_ms BETWEEN 50 AND 60000),
  error_rate   REAL NOT NULL DEFAULT 0.01 CHECK (error_rate > 0 AND error_rate < 1),
  updated_at   TEXT NOT NULL
);

-- source 'probe': one synthetic GET (ok, latency_ms). source 'log': one log sweep read of a project's app (lines, errors).
-- simulated = 1 rows exist only inside a simulate_slo_breach call and are removed before it returns.
CREATE TABLE IF NOT EXISTS slo_samples (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  ts         TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('probe', 'log')),
  ok         INTEGER NOT NULL DEFAULT 1 CHECK (ok IN (0, 1)),
  latency_ms INTEGER,
  lines      INTEGER NOT NULL DEFAULT 0,
  errors     INTEGER NOT NULL DEFAULT 0,
  simulated  INTEGER NOT NULL DEFAULT 0 CHECK (simulated IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_slo_samples_project_ts ON slo_samples (project_id, ts);

CREATE TABLE IF NOT EXISTS slo_blocks (
  project_id TEXT PRIMARY KEY,
  week       TEXT NOT NULL,
  since      TEXT NOT NULL,
  consumed   REAL NOT NULL,
  reason     TEXT NOT NULL DEFAULT '',
  request_id INTEGER,
  simulated  INTEGER NOT NULL DEFAULT 0 CHECK (simulated IN (0, 1))
);
