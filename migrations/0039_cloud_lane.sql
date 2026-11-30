-- RT-0253 (ADR 0044): a Claude cloud session works a request through a pass scoped to that one request, and may read
-- the project's cloud kit: secrets the owner allows in the cloud, sealed under OPS_VAULT_KEY.
CREATE TABLE cloud_passes (
  request_id   INTEGER PRIMARY KEY REFERENCES requests (id),
  session      TEXT NOT NULL DEFAULT '',
  expires_at   INTEGER NOT NULL,
  revoked      INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  created_at   TEXT NOT NULL
);

CREATE TABLE cloud_kits (
  project_id TEXT PRIMARY KEY REFERENCES projects (id),
  cipher     TEXT NOT NULL,
  names      TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
