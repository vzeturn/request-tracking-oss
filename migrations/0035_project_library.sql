-- RT-0228 (ADR 0039): project library and account administration through the hub.
-- Organisation admins (owner always admin) may run sensitive account actions on their organisation's projects after a
-- fresh step-up (passkey, or an e-mailed 6-digit code). Only the audit is kept; temporary passwords are never stored.
ALTER TABLE users ADD COLUMN org_admin INTEGER NOT NULL DEFAULT 0;

-- Step-up is bound to the session that did it: a stolen cookie of another session gains nothing.
ALTER TABLE sessions ADD COLUMN stepup_at TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN stepup_method TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS library_actions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor       TEXT NOT NULL,
  org         TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  scope       TEXT NOT NULL CHECK (scope IN ('platform', 'tenant')),
  tenant_id   TEXT NOT NULL DEFAULT '',
  account_id  TEXT NOT NULL DEFAULT '',
  action      TEXT NOT NULL,
  reason      TEXT NOT NULL,
  -- pending (call in flight), ok, unsupported, failed
  result      TEXT NOT NULL DEFAULT 'pending',
  error_code  TEXT NOT NULL DEFAULT '',
  ip          TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_actions_actor ON library_actions (actor, created_at);
CREATE INDEX IF NOT EXISTS idx_library_actions_org ON library_actions (org, created_at);
CREATE INDEX IF NOT EXISTS idx_library_actions_project ON library_actions (project_id, scope, action, result);

CREATE TABLE IF NOT EXISTS stepup_passkeys (
  credential_id TEXT PRIMARY KEY,
  email         TEXT NOT NULL REFERENCES users(email),
  public_key    TEXT NOT NULL,
  counter       INTEGER NOT NULL DEFAULT 0,
  transports    TEXT NOT NULL DEFAULT '[]',
  label         TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  last_used_at  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_stepup_passkeys_email ON stepup_passkeys (email);

CREATE TABLE IF NOT EXISTS stepup_challenges (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  email      TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('register', 'authenticate')),
  challenge  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stepup_challenges_session ON stepup_challenges (session_id, kind, created_at);

CREATE TABLE IF NOT EXISTS stepup_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  email      TEXT NOT NULL,
  salt       TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  tries      INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used_at    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stepup_codes_session ON stepup_codes (session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_stepup_codes_email ON stepup_codes (email, created_at);
