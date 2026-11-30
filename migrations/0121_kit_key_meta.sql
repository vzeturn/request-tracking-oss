-- RT-1083 (ADR 0134): expiry ledger of every key in every project kit. Names only, never a value. One row per
-- (project, name), filled by the daily kit-expiry sweep: the key's kind, when it expires (unknown = ''), when it was last
-- probed, what the probe saw (ok | expiring | revoked | app_gone | unknown), how it is renewed (hub_fly_mint |
-- cloudflare_roll | vault_rotation | imac_fly | capability | none) and a short note. A key dropped from a kit is deleted
-- from the ledger by the sweep.
CREATE TABLE IF NOT EXISTS kit_key_meta (
  project_id      TEXT NOT NULL,
  name            TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'unknown',
  expires_at      TEXT NOT NULL DEFAULT '',
  last_checked_at TEXT NOT NULL DEFAULT '',
  last_status     TEXT NOT NULL DEFAULT 'unknown',
  renew_strategy  TEXT NOT NULL DEFAULT 'none',
  note            TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (project_id, name)
);
CREATE INDEX IF NOT EXISTS idx_kit_key_meta_status ON kit_key_meta (last_status, expires_at);
