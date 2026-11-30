-- RT-1165: structured reports of why a routine session could not work (key missing/expired, door denied, auto-mode
-- block, tool forbidden). Names only (key, tool or door), never a value. `preflight` rows count the sessions whose
-- lead.sh check found everything it needs (ok = 1) or something missing (ok = 0, missing = names).
CREATE TABLE IF NOT EXISTS session_failures (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  subject      TEXT NOT NULL DEFAULT '',
  door         TEXT NOT NULL DEFAULT '',
  request_code TEXT NOT NULL DEFAULT '',
  detail       TEXT NOT NULL DEFAULT '',
  at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_failures_account_at ON session_failures (account, at);
CREATE INDEX IF NOT EXISTS idx_session_failures_at ON session_failures (at);

CREATE TABLE IF NOT EXISTS session_preflights (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  ok      INTEGER NOT NULL,
  missing TEXT NOT NULL DEFAULT '',
  at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_preflights_at ON session_preflights (at);
