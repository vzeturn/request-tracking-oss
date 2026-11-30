-- RT-0523 (ADR 0085): a partner organisation's own AI agent talks to the hub over MCP (`/mcp/partner`).
-- partner_agent_keys: one row per key, bound to ONE organisation. Only the SHA-256 of the full key is kept; the key is
-- shown once at mint. Limits are per key (fixed windows): calls per hour, calls per day, request creations per day.
CREATE TABLE IF NOT EXISTS partner_agent_keys (
  id              TEXT PRIMARY KEY,
  org             TEXT NOT NULL REFERENCES orgs (id),
  label           TEXT NOT NULL,
  key_hash        TEXT NOT NULL UNIQUE,
  per_hour        INTEGER NOT NULL DEFAULT 120,
  per_day         INTEGER NOT NULL DEFAULT 1000,
  creates_per_day INTEGER NOT NULL DEFAULT 30,
  expires_at      TEXT,
  revoked_at      TEXT,
  created_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  last_used_at    TEXT,
  calls_total     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_partner_agent_keys_org ON partner_agent_keys (org);

-- One row per call through a known key (also refused, rate-limited, revoked or expired): ids and outcome only, never the
-- key or the call's free text.
CREATE TABLE IF NOT EXISTS partner_agent_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id     TEXT NOT NULL,
  org        TEXT NOT NULL,
  tool       TEXT NOT NULL,
  request_id INTEGER,
  outcome    TEXT NOT NULL,
  error      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_partner_agent_audit_key ON partner_agent_audit (key_id, id);
CREATE INDEX IF NOT EXISTS idx_partner_agent_audit_org ON partner_agent_audit (org, id);

-- Fixed-window counters: bucket 'h:<YYYY-MM-DDTHH>', 'd:<YYYY-MM-DD>' or 'c:<YYYY-MM-DD>' (creates), counted with one
-- UPSERT ... RETURNING so two concurrent calls never read the same count.
CREATE TABLE IF NOT EXISTS partner_agent_rate (
  key_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  count  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, bucket)
);
