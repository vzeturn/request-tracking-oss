-- RT-1304: what happened inside a routine session, as one digest row per report: lead.sh reads the session's Claude Code
-- transcript (source 'lead'), the iMac pushes digests of routine run logs (source 'collector'), and the hub notes an account
-- whose wake went unanswered (source 'hub', outcome 'silent'). `signals` is a JSON array of {kind, subject, detail}: names
-- and cleaned short details only, never a token, key value, tool output body or request text.
CREATE TABLE IF NOT EXISTS session_logs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account      TEXT NOT NULL,
  source       TEXT NOT NULL CHECK (source IN ('lead', 'collector', 'hub')),
  session_ref  TEXT NOT NULL DEFAULT '',
  request_code TEXT NOT NULL DEFAULT '',
  outcome      TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'error', 'silent')),
  denials      INTEGER NOT NULL DEFAULT 0,
  errors       INTEGER NOT NULL DEFAULT 0,
  signals      TEXT NOT NULL DEFAULT '[]',
  summary      TEXT NOT NULL DEFAULT '',
  at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_logs_at ON session_logs (at);
CREATE INDEX IF NOT EXISTS idx_session_logs_account_at ON session_logs (account, at);
