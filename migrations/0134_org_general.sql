-- RT-1246: platform projects that belong to no organisation live in the "general" organisation.
INSERT OR IGNORE INTO orgs (id, name, discord_channel_id, created_at)
  VALUES ('general', 'General', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
UPDATE projects SET org = 'general' WHERE id IN ('dev-library', 'request-tracking', 'design-hub', 'adms-attendance', 'shared-core');
