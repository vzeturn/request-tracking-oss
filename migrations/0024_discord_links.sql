-- ADR 0024: partners act on Discord as their RT account. A Discord user proves an e-mail with a one-time code sent to
-- it; the link then maps that Discord user to the account (role and organisation come from `users`, always current).
CREATE TABLE discord_links (
  discord_user_id TEXT PRIMARY KEY,
  email           TEXT NOT NULL REFERENCES users(email),
  linked_at       TEXT NOT NULL,
  -- The organisation whose Discord role this member holds; '' until the role is given (the cron retries).
  role_org        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX discord_links_email ON discord_links (email);

-- One pending code per Discord user: only its hash is kept, it expires after 15 minutes and 5 wrong tries.
CREATE TABLE discord_link_codes (
  discord_user_id TEXT PRIMARY KEY,
  email           TEXT NOT NULL,
  code_hash       TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  sent_at         TEXT NOT NULL
);

-- The Discord role given to the linked members of an organisation; its forum is visible to that role.
ALTER TABLE orgs ADD COLUMN discord_role_id TEXT NOT NULL DEFAULT '';
