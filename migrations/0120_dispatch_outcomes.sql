-- RT-1043 (ADR 0131): outcome ledger. One row per hand-over of a request to a cloud session: the route it got (tier, model,
-- effort, reviewer), the account that took it, and how the hand-over ended, so the router can learn from results instead
-- of running open loop. `outcome` is 'open' while the session holds the request, then delivered | waiting_owner | parked
-- (scheduled/partner/hub wait) | empty (the session never touched it) | returned (touched, then lost without a result).
-- `rework` is 1 when a delivered request was reopened afterwards. `cost_usd` is the list price of the sessions tied to the
-- request (ai_session_requests), split evenly over the requests each session worked; it fills in as usage is pushed.
CREATE TABLE IF NOT EXISTS dispatch_outcomes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    INTEGER NOT NULL REFERENCES requests (id),
  project_id    TEXT NOT NULL,
  account       TEXT NOT NULL DEFAULT '',
  session       TEXT NOT NULL DEFAULT '',
  tier          TEXT NOT NULL DEFAULT '',
  model         TEXT NOT NULL DEFAULT '',
  effort        TEXT NOT NULL DEFAULT '',
  reviewer      TEXT NOT NULL DEFAULT '',
  granted_at    TEXT NOT NULL,
  settled_at    TEXT NOT NULL DEFAULT '',
  outcome       TEXT NOT NULL DEFAULT 'open',
  minutes       INTEGER NOT NULL DEFAULT 0,
  review_rounds INTEGER NOT NULL DEFAULT 0,
  failed_rounds INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  rework        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_dispatch_outcomes_request ON dispatch_outcomes (request_id, id);
CREATE INDEX IF NOT EXISTS idx_dispatch_outcomes_granted ON dispatch_outcomes (granted_at);
