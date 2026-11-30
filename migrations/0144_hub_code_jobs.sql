-- RT-1523 (ADR 0163): audit of the hub's own code jobs. The hub opens a workspace on the code runner (Fly app
-- rt-code-runner), lets its model edit the docs a simple approved request names, runs the check, and opens a pull request
-- of a cloud/* branch through the git relay; a session reviews, merges and delivers. One row per attempt; round_key
-- (decided_at) keeps one attempt per approval round.
-- Additive only: a new table and two indexes, nothing existing changes.
CREATE TABLE IF NOT EXISTS hub_code_jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  round_key   TEXT NOT NULL DEFAULT '',
  repo        TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'done', 'handed_off', 'skipped', 'failed')),
  reason      TEXT NOT NULL DEFAULT '',
  branch      TEXT NOT NULL DEFAULT '',
  pr_url      TEXT NOT NULL DEFAULT '',
  files       TEXT NOT NULL DEFAULT '[]',
  calls       INTEGER NOT NULL DEFAULT 0,
  cost_usd    REAL NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS hub_code_jobs_round ON hub_code_jobs (request_id, round_key);
CREATE INDEX IF NOT EXISTS hub_code_jobs_created ON hub_code_jobs (created_at);
