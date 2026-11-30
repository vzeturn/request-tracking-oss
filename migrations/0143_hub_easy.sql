-- RT-1512 (ADR 0160): audit of the easy requests the hub settles by itself, without waking an iMac or cloud session.
-- One row per attempt: class grant ("Cấp cho trợ lý AI: ..."), alert_quiet (an alert whose state probe went quiet) or
-- accept_rerun (an AI acceptance check that returned no answer, run again). round_key keeps one attempt per round.
-- Additive only: a new table and two indexes, nothing existing changes.
CREATE TABLE IF NOT EXISTS hub_easy_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  class       TEXT NOT NULL CHECK (class IN ('grant', 'alert_quiet', 'accept_rerun')),
  round_key   TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'queued', 'done', 'handed_off', 'skipped', 'failed')),
  reason      TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS hub_easy_runs_round ON hub_easy_runs (request_id, class, round_key);
CREATE INDEX IF NOT EXISTS hub_easy_runs_created ON hub_easy_runs (created_at);
