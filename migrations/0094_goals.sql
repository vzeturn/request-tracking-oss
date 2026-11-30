-- RT-0520 (ADR 0100): goals next to requests. The owner sets a measurable metric of one project, a target, a deadline
-- and an AI budget; a daily job records the metric (no model call), a weekly planner proposes child requests, and the
-- goal stops itself when the target is reached, the deadline passes or the budget is spent. `requests` is not touched:
-- children are linked through goal_requests. The metric is validated in code (src/services/goalMetrics.ts) so a new
-- metric needs no table rebuild.
CREATE TABLE goals (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id        TEXT NOT NULL REFERENCES projects (id),
  title             TEXT NOT NULL,
  metric            TEXT NOT NULL,
  direction         TEXT NOT NULL CHECK (direction IN ('up', 'down')),
  baseline          REAL,
  target            REAL NOT NULL,
  deadline          TEXT NOT NULL,
  budget_usd        REAL NOT NULL,
  spent_usd         REAL NOT NULL DEFAULT 0,
  approval          TEXT NOT NULL DEFAULT 'owner' CHECK (approval IN ('owner', 'policy')),
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reached', 'budget_exhausted', 'expired', 'closed')),
  status_note       TEXT NOT NULL DEFAULT '',
  last_value        REAL,
  last_measured_on  TEXT,
  last_planned_week TEXT NOT NULL DEFAULT '',
  -- The stop notification: sent once per stop (notified_at), retried a few times when every channel failed.
  notified_at       TEXT,
  notified_via      TEXT NOT NULL DEFAULT '',
  notify_attempts   INTEGER NOT NULL DEFAULT 0,
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  closed_at         TEXT
);
CREATE INDEX idx_goals_status ON goals (status, project_id);

-- One sample per goal and Vietnam day; a re-run of the day's measurement overwrites it.
CREATE TABLE goal_samples (
  goal_id INTEGER NOT NULL REFERENCES goals (id),
  day     TEXT NOT NULL,
  value   REAL,
  PRIMARY KEY (goal_id, day)
);

-- The child requests the planner filed for a goal, with the reason it gave.
CREATE TABLE goal_requests (
  goal_id    INTEGER NOT NULL REFERENCES goals (id),
  request_id INTEGER NOT NULL REFERENCES requests (id),
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (goal_id, request_id)
);
CREATE INDEX idx_goal_requests_request ON goal_requests (request_id);
