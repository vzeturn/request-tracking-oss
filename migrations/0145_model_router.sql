-- RT-1526 (ADR 0164): model router. A cheap Haiku reading of the model and effort a request needs (model_router_triage),
-- checked against a deterministic risk floor, and one row per routing that compares the recommendation with the route
-- really used (model_router_decisions). Shadow mode (the default) records and applies nothing; the owner switches it on
-- once 50 requests have been compared.
CREATE TABLE IF NOT EXISTS model_router_triage (
  request_id   INTEGER PRIMARY KEY REFERENCES requests (id),
  -- ok: Haiku answered; failed: no usable answer (the rule route stands, never retried for this request).
  state        TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'failed')),
  task_class   TEXT NOT NULL DEFAULT '',
  model        TEXT NOT NULL DEFAULT '',
  effort       TEXT NOT NULL DEFAULT '',
  confidence   REAL NOT NULL DEFAULT 0,
  reason       TEXT NOT NULL DEFAULT '',
  -- What the floor made of it when it was read (the iMac lane uses this; the cloud recomputes at the grant).
  risky        INTEGER NOT NULL DEFAULT 0,
  risk_hits    TEXT NOT NULL DEFAULT '',
  rec_model    TEXT NOT NULL DEFAULT '',
  rec_effort   TEXT NOT NULL DEFAULT '',
  call_model   TEXT NOT NULL DEFAULT '',
  cost_usd     REAL NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_router_triage_created ON model_router_triage (created_at);

CREATE TABLE IF NOT EXISTS model_router_decisions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id       INTEGER NOT NULL REFERENCES requests (id),
  lane             TEXT NOT NULL DEFAULT 'cloud',
  mode             TEXT NOT NULL CHECK (mode IN ('shadow', 'on')),
  task_class       TEXT NOT NULL DEFAULT '',
  risky            INTEGER NOT NULL DEFAULT 0,
  floor_model      TEXT NOT NULL,
  floor_effort     TEXT NOT NULL,
  suggested_model  TEXT NOT NULL DEFAULT '',
  suggested_effort TEXT NOT NULL DEFAULT '',
  confidence       REAL NOT NULL DEFAULT 0,
  rec_model        TEXT NOT NULL,
  rec_effort       TEXT NOT NULL,
  actual_model     TEXT NOT NULL,
  actual_effort    TEXT NOT NULL,
  applied          INTEGER NOT NULL DEFAULT 0,
  reason           TEXT NOT NULL DEFAULT '',
  decided_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_router_decisions_request ON model_router_decisions (request_id);
CREATE INDEX IF NOT EXISTS idx_model_router_decisions_at ON model_router_decisions (decided_at);

-- Cost per completed task: the ledger also keeps the tokens of the sessions tied to the hand-over, how many times the
-- delivery was reopened, the AI acceptance check's state of that delivery and the router's task class.
ALTER TABLE dispatch_outcomes ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dispatch_outcomes ADD COLUMN reopens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dispatch_outcomes ADD COLUMN accept_state TEXT NOT NULL DEFAULT '';
ALTER TABLE dispatch_outcomes ADD COLUMN task_class TEXT NOT NULL DEFAULT '';
