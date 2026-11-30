-- RT-1050 slice D (ADR 0136): acceptance criteria turned into runnable checks, run at deliver and kept as regression.
-- One row per check; `spec` is the check as data (JSON), `spec_key` its sha256 so regenerating the same criteria is idempotent.
-- `script` holds the Playwright script of a playwright check (stored for regression, never run inside the Worker).
-- `state` superseded = the criteria changed and the check is no longer produced; kept for history, never run.
-- `regression` 1 = the request was delivered with this check not failing: it is part of the project's regression suite.
-- `mutation_score` = caught / total mutants of the last run (null: never assessed, or the check did not run).
CREATE TABLE IF NOT EXISTS acceptance_checks (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id      INTEGER NOT NULL REFERENCES requests (id),
  project_id      TEXT NOT NULL REFERENCES projects (id),
  criterion_index INTEGER NOT NULL,
  criterion       TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('http_probe', 'playwright', 'dl_agent_aggregate')),
  spec            TEXT NOT NULL,
  spec_key        TEXT NOT NULL,
  script          TEXT NOT NULL DEFAULT '',
  host            TEXT NOT NULL DEFAULT '',
  state           TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'superseded')),
  regression      INTEGER NOT NULL DEFAULT 0 CHECK (regression IN (0, 1)),
  mutation_score  REAL,
  last_status     TEXT NOT NULL DEFAULT '' CHECK (last_status IN ('', 'pass', 'fail', 'error', 'stored_not_run')),
  last_run_at     TEXT,
  created_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_acceptance_checks_key ON acceptance_checks (request_id, spec_key);
CREATE INDEX IF NOT EXISTS idx_acceptance_checks_project ON acceptance_checks (project_id, regression, state);

-- One row per execution of a check. `stored_not_run` is a check no runner in the Worker can execute: it is never a pass.
CREATE TABLE IF NOT EXISTS acceptance_check_runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  check_id       INTEGER NOT NULL REFERENCES acceptance_checks (id),
  request_id     INTEGER NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('pass', 'fail', 'error', 'stored_not_run')),
  http_status    INTEGER,
  detail         TEXT NOT NULL DEFAULT '',
  mutants_total  INTEGER NOT NULL DEFAULT 0,
  mutants_caught INTEGER NOT NULL DEFAULT 0,
  duration_ms    INTEGER NOT NULL DEFAULT 0,
  trigger_kind   TEXT NOT NULL DEFAULT 'manual' CHECK (trigger_kind IN ('deliver', 'manual')),
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acceptance_runs_check ON acceptance_check_runs (check_id, id);
CREATE INDEX IF NOT EXISTS idx_acceptance_runs_request ON acceptance_check_runs (request_id, id);
