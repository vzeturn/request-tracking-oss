-- RT-1174: incident runbooks. One row per incident the hub tried to heal by itself before telling the owner.
-- state: checking (first attempt did not clear it, a recheck is due), healed (safe steps cleared it, nobody told), failed (owner told).
CREATE TABLE IF NOT EXISTS runbook_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL,
  request_id  INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  severity    TEXT NOT NULL DEFAULT 'warning' CHECK (severity IN ('critical', 'warning')),
  title       TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL DEFAULT 'checking' CHECK (state IN ('checking', 'healed', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  steps       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  due_at      TEXT NOT NULL DEFAULT '',
  finished_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_runbook_runs_state ON runbook_runs (state, due_at);
CREATE INDEX IF NOT EXISTS idx_runbook_runs_kind ON runbook_runs (kind, created_at);
