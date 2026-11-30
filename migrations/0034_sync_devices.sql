-- Machine sync through the hub (ADR 0038, RT-0227): enrolled Macs, one-time enrol codes, the encrypted vault's
-- versions, the shared state (recovery recipient, re-key flag) and an audit row for every call.

-- One row per enrolled Mac. The hub keeps only the device's public age recipient and the sha256 of its token.
CREATE TABLE IF NOT EXISTS sync_devices (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  name TEXT NOT NULL,
  hostname TEXT NOT NULL,
  arch TEXT NOT NULL,
  os_version TEXT NOT NULL DEFAULT '',
  age_recipient TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'revoked', 'rejected')),
  created_at TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  revoked_by TEXT,
  revoked_at TEXT,
  last_seen_at TEXT,
  last_ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_devices_status ON sync_devices (status);

-- The owner's one-time enrol codes, stored hashed; valid 30 minutes, single use.
CREATE TABLE IF NOT EXISTS sync_enrol_codes (
  code_hash TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by_device TEXT
);

-- Vault versions. A row is claimed (complete = 0) before its bytes go to R2 so two uploads on the same base cannot
-- both win; only complete rows are offered to devices. The hub keeps the newest 10.
CREATE TABLE IF NOT EXISTS sync_vault (
  version INTEGER PRIMARY KEY AUTOINCREMENT,
  r2_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  recipients TEXT NOT NULL,
  sealed_by TEXT NOT NULL,
  complete INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- Single row: the recovery recipient (public) and whether the recipient set changed since the last seal.
CREATE TABLE IF NOT EXISTS sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  recovery_recipient TEXT,
  rekey_needed INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO sync_state (id, recovery_recipient, rekey_needed) VALUES (1, NULL, 0);

-- Every call through a sync door or an owner action on devices. Enrol attempts per IP feed the rate limit.
CREATE TABLE IF NOT EXISTS sync_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT,
  action TEXT NOT NULL,
  version INTEGER,
  ip TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_audit_ip ON sync_audit (ip, action, at);
CREATE INDEX IF NOT EXISTS idx_sync_audit_device ON sync_audit (device_id, action);
