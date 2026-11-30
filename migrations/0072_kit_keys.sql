-- RT-0479: a kit key lets a Claude cloud session that is not dispatched by the hub (an interactive session in a shared
-- cloud environment, e.g. the designer's) read one project's cloud kit. Only the SHA-256 of the secret part is stored;
-- the owner or the iMac issues and revokes keys, every read is logged in cloud_kit_log as actor "kitkey:<label>".
CREATE TABLE IF NOT EXISTS kit_keys (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects (id),
  label        TEXT NOT NULL,
  hash         TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  revoked_at   TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_kit_keys_project ON kit_keys (project_id);
