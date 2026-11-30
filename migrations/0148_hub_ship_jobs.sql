-- RT-1621 (ADR 0168): audit of the hub's ship jobs. After the hub merged a pull request of its own code job (ADR 0165),
-- it runs the project's repo gate on the code runner with that project's deploy token(s) injected for the job only,
-- checks that the running version is the merge, verifies the acceptance criteria on the running product and delivers.
-- Queued by slice 1's merge hook (HubCodeDeps.onMerged, final slice only); state lives here so a gate longer than a
-- cron tick resumes on the next tick. One row per merge: state, deploy exit, the version seen, the numbered verify lines and the cost of the verify pass.
-- Cron ticks overlap (every 5 minutes, a tick up to ~15), so a tick moves a row only after it took the row's lease
-- (lease_until) and every state change is a compare-and-set on the state it leaves (RT-1621 review).
-- Additive only: a new table and two indexes, nothing existing changes.
CREATE TABLE IF NOT EXISTS hub_ship_jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    INTEGER NOT NULL REFERENCES requests (id),
  code_job_id   INTEGER REFERENCES hub_code_jobs (id),
  project_id    TEXT NOT NULL DEFAULT '',
  repo          TEXT NOT NULL DEFAULT '',
  merge_sha     TEXT NOT NULL,
  pr_url        TEXT NOT NULL DEFAULT '',
  runner_job    TEXT NOT NULL DEFAULT '',
  state         TEXT NOT NULL DEFAULT 'queued'
                CHECK (state IN ('queued', 'deploying', 'verifying', 'delivered', 'handed_off', 'skipped', 'failed')),
  reason        TEXT NOT NULL DEFAULT '',
  -- Exit of the repo gate (0 ok, 1 refused, 2 rolled back, 3 downtime); NULL until it ends or when it timed out.
  deploy_exit   INTEGER,
  deploy_ms     INTEGER NOT NULL DEFAULT 0,
  -- End of the gate's output, every kit value and secret shape masked.
  deploy_tail   TEXT NOT NULL DEFAULT '',
  version_seen  TEXT NOT NULL DEFAULT '',
  verify_lines  TEXT NOT NULL DEFAULT '',
  partner_check TEXT NOT NULL DEFAULT '',
  calls         INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  -- When the gate started on the runner (its timeout counts from here) and when it ended with exit 0.
  started_at    TEXT,
  deployed_at   TEXT,
  finished_at   TEXT,
  -- Until when one cron tick holds the row for its step (ISO); NULL or past = free. Longer than a tick's wall.
  lease_until   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS hub_ship_jobs_merge ON hub_ship_jobs (request_id, merge_sha);
CREATE INDEX IF NOT EXISTS hub_ship_jobs_state ON hub_ship_jobs (state, created_at);
