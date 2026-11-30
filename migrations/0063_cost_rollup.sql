-- RT-0391: the hub rolls costs up itself, every 8 hours, and keeps the start-of-day figure so the cost page can show
-- how much a day has added. Both tables are append-only evidence: nothing here is a source of truth for money, the
-- work_logs and cost_statements rows stay that.

-- One row per rollup run: when it ran, what it read, what it came to. Lets anyone read back a figure's provenance.
CREATE TABLE IF NOT EXISTS cost_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slot TEXT NOT NULL,              -- the 8-hour window the run belongs to (YYYY-MM-DDTHH, Vietnam time)
  ran_at TEXT NOT NULL,
  month TEXT NOT NULL,
  sources TEXT NOT NULL DEFAULT '', -- JSON: which tables and row counts the figures came from
  logged_vnd INTEGER NOT NULL DEFAULT 0,
  reference_vnd INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS cost_runs_slot ON cost_runs (slot);

-- The figure as it stood at 00:00 Vietnam time of a day, per organisation ('' = every organisation together). Stored,
-- never recomputed: late work logs for an earlier day must not move the baseline a day's increase is measured from.
CREATE TABLE IF NOT EXISTS cost_snapshots (
  day TEXT NOT NULL,               -- YYYY-MM-DD, Vietnam time
  org TEXT NOT NULL DEFAULT '',
  month TEXT NOT NULL,
  logged_vnd INTEGER NOT NULL DEFAULT 0,
  reference_vnd INTEGER NOT NULL DEFAULT 0,
  taken_at TEXT NOT NULL,
  PRIMARY KEY (day, org)
);
