-- The Worker's own sessions (ADR 0003). A session is created either after a Cloudflare Access sign-in at
-- /login (kind 'login', 30 days) or by opening a one-time device link (kind 'device', one year).
-- Only SHA-256 hashes of the cookie token and of the link code are stored.
CREATE TABLE sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash   TEXT NOT NULL UNIQUE,
  email        TEXT NOT NULL REFERENCES users(email),
  kind         TEXT NOT NULL CHECK (kind IN ('login', 'device')),
  label        TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at   TEXT
);
CREATE INDEX sessions_email ON sessions (email);

CREATE TABLE device_links (
  code_hash  TEXT PRIMARY KEY,
  email      TEXT NOT NULL REFERENCES users(email),
  label      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
