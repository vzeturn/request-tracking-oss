-- RT-0255 (ADR 0047): the hub signs people into the platform consoles as an OIDC provider for Cloudflare Access.
-- One-time authorization codes, stored hashed, live 60 seconds.
CREATE TABLE oidc_codes (
  code_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  nonce TEXT NOT NULL DEFAULT '',
  code_challenge TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX oidc_codes_expires ON oidc_codes (expires_at);

-- Where a device link lands after signing in: '' = home, '/consoles' for a trust link handed out by an organisation admin.
ALTER TABLE device_links ADD COLUMN next TEXT NOT NULL DEFAULT '';
