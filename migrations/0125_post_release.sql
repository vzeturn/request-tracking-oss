-- RT-1050 slice F (ADR 0138): post-release safety net. A watch follows each delivered deploy for a window and ends in a
-- terminal state; synthetic probes are the URLs the hub fetches while a watch is open.
CREATE TABLE post_release_watch (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id          INTEGER NOT NULL REFERENCES requests (id),
  project_id          TEXT NOT NULL,
  -- Commit of the deploy; deploy_bundle_id is its signed evidence bundle ('' when the deploy named no bundle).
  deploy_ref          TEXT NOT NULL,
  deploy_bundle_id    TEXT NOT NULL DEFAULT '',
  -- watching is the only open state; expired = the window (plus grace) ended without any usable signal.
  state               TEXT NOT NULL DEFAULT 'watching' CHECK (state IN ('watching', 'healthy', 'regressed', 'rolled_back', 'expired')),
  window_minutes      INTEGER NOT NULL CHECK (window_minutes BETWEEN 5 AND 1440),
  -- Sentry events per hour in the 24 h before the release (0 when Sentry was not reachable at start).
  baseline_error_rate REAL NOT NULL DEFAULT 0,
  release_at          TEXT NOT NULL,
  started_at          TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  last_checked_at     TEXT NOT NULL DEFAULT '',
  checks              INTEGER NOT NULL DEFAULT 0,
  -- Checks that had at least one real signal (a probe ran or Sentry answered); 0 at expiry means "expired", not "healthy".
  signals_seen        INTEGER NOT NULL DEFAULT 0,
  probe_fail_streak   INTEGER NOT NULL DEFAULT 0,
  reason              TEXT NOT NULL DEFAULT '',
  last_evidence       TEXT NOT NULL DEFAULT '',
  -- JSON rollback plan, filed when the watch regresses; the hub never executes it.
  rollback_plan       TEXT NOT NULL DEFAULT '',
  incident_request_id INTEGER REFERENCES requests (id),
  incident_attempts   INTEGER NOT NULL DEFAULT 0,
  decided_at          TEXT NOT NULL DEFAULT '',
  UNIQUE (request_id, deploy_ref)
);
CREATE INDEX idx_post_release_state ON post_release_watch (state, expires_at);
CREATE INDEX idx_post_release_project ON post_release_watch (project_id, deploy_ref);

CREATE TABLE synthetic_probes (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id       TEXT NOT NULL,
  url              TEXT NOT NULL,
  expect_status    INTEGER NOT NULL DEFAULT 200 CHECK (expect_status BETWEEN 100 AND 599),
  interval_minutes INTEGER NOT NULL DEFAULT 5 CHECK (interval_minutes BETWEEN 1 AND 60),
  active           INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE (project_id, url)
);
CREATE INDEX idx_synthetic_probes_project ON synthetic_probes (project_id, active);
