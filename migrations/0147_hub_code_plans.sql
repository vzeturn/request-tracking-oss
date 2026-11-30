-- RT-1621 (ADR 0165, slice 1): multi-round plans of the hub's full code jobs. When the model judges an approved request
-- too big for one job it returns ordered slices (goal, files, test); the hub stores them here and works one slice per
-- later job round, each its own commit, PR and merge. next_slice is the slice to work next, attempts the failed tries of
-- it (two stop the plan). One plan per request and approval round (round_key = requests.decided_at, as hub_code_jobs).
-- hub_code_loops (same slice): a full job that reaches the end of a cron tick (the Worker's ~15 minute wall) saves its
-- loop here (turns so far, files read and edited, test marks, steps, active minutes and spend) and keeps its runner
-- workspace open; the next tick continues it. state: active (a tick works it), paused (saved, waiting for the next
-- tick), closed (the job ended). One row per hub_code_jobs attempt.
-- Additive only: two new tables and two indexes, nothing existing changes.
CREATE TABLE IF NOT EXISTS hub_code_plans (
  request_id INTEGER NOT NULL REFERENCES requests (id),
  round_key  TEXT NOT NULL DEFAULT '',
  slices     TEXT NOT NULL DEFAULT '[]',
  next_slice INTEGER NOT NULL DEFAULT 0,
  attempts   INTEGER NOT NULL DEFAULT 0,
  state      TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'done', 'handed_off')),
  reason     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (request_id, round_key)
);
CREATE INDEX IF NOT EXISTS hub_code_plans_state ON hub_code_plans (state);

CREATE TABLE IF NOT EXISTS hub_code_loops (
  run_id     INTEGER PRIMARY KEY REFERENCES hub_code_jobs (id),
  request_id INTEGER NOT NULL REFERENCES requests (id),
  runner_job TEXT NOT NULL,
  base_sha   TEXT NOT NULL DEFAULT '',
  state      TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'closed')),
  loop       TEXT NOT NULL DEFAULT '',
  steps      INTEGER NOT NULL DEFAULT 0,
  used_ms    INTEGER NOT NULL DEFAULT 0,
  calls      INTEGER NOT NULL DEFAULT 0,
  cost_usd   REAL NOT NULL DEFAULT 0,
  ticks      INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS hub_code_loops_state ON hub_code_loops (state, request_id);
