-- RT-1049 (ADR 0136): closed-loop tuning. Every change of a dispatch knob runs as an experiment: the value it replaced, hard
-- bounds, an expiry, and the target metrics of the period before it (baseline). The cron compares the metrics since it started
-- with the baseline and puts the old value back when they got worse. `old_value`/`new_value` are JSON ('null' = the knob was /
-- becomes unset, so its default applies). status: active | kept | reverted | superseded | cancelled.
CREATE TABLE IF NOT EXISTS tuning_experiments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  knob          TEXT NOT NULL,
  old_value     TEXT NOT NULL DEFAULT 'null',
  new_value     TEXT NOT NULL DEFAULT 'null',
  lower_bound   REAL NOT NULL,
  upper_bound   REAL NOT NULL,
  source        TEXT NOT NULL DEFAULT 'owner',
  actor         TEXT NOT NULL DEFAULT '',
  reason        TEXT NOT NULL DEFAULT '',
  started_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  ended_at      TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active',
  baseline      TEXT NOT NULL DEFAULT '{}',
  result        TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_tuning_experiments_status ON tuning_experiments (status, knob);
CREATE INDEX IF NOT EXISTS idx_tuning_experiments_started ON tuning_experiments (started_at);

-- Journal of the loop: proposal, start, keep, revert, supersede, cancel. One row per event, newest last.
CREATE TABLE IF NOT EXISTS tuning_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at            TEXT NOT NULL,
  experiment_id INTEGER NOT NULL DEFAULT 0,
  knob          TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL,
  detail        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_tuning_log_at ON tuning_log (at);

-- The weekly self-assessment of the dispatch against the nine 5-star criteria, one row per ISO week.
CREATE TABLE IF NOT EXISTS dispatch_scorecards (
  week          TEXT PRIMARY KEY,
  created_at    TEXT NOT NULL,
  met           INTEGER NOT NULL,
  total         INTEGER NOT NULL,
  figures       TEXT NOT NULL,
  posted_at     TEXT NOT NULL DEFAULT ''
);
