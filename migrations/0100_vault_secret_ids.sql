-- RT-0668 (ADR 0101 amendment "Secret-id rotation"): the hub rotates the secret ids of its own Vault AppRoles before they
-- expire. A Worker cannot change its own Worker secrets, so a rotated secret id is kept here, sealed under OPS_VAULT_KEY
-- (AES-GCM, associated data 'vault-secret-id:<role>'), and preferred over VAULT_HUB_AI_SECRET_ID / VAULT_KIT_WRITER_SECRET_ID.
-- No row = the Worker secret is used, as before. The accessor is not a secret: it names the id for lookup and destroy.
-- hub-admin's own secret id lives in the request-tracking kit, not here.
CREATE TABLE vault_secret_ids (
  role       TEXT PRIMARY KEY CHECK (role IN ('hub-ai', 'hub-kit-writer')),
  cipher     TEXT NOT NULL,
  accessor   TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT
);
