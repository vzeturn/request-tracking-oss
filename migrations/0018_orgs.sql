-- Organisations as data (ADR 0016): Request Tracking serves every project of SR, each project belongs to one
-- organisation, and a partner or viewer sees only their own organisation's projects.
-- discord_channel_id: the channel that mirrors the organisation's requests; 'default' means the DISCORD_CHANNEL_ID
-- secret, NULL means the organisation's requests are not mirrored to Discord at all.
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  discord_channel_id TEXT,
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO orgs (id, name, discord_channel_id, created_at) VALUES
  ('acme', 'Acme', 'default', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('sr', 'SR', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- Any organisation already in use keeps working, named by its id until the owner renames it.
INSERT OR IGNORE INTO orgs (id, name, discord_channel_id, created_at)
  SELECT DISTINCT org, org, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM projects WHERE org <> '';
INSERT OR IGNORE INTO orgs (id, name, discord_channel_id, created_at)
  SELECT DISTINCT org, org, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM users WHERE org <> '';
