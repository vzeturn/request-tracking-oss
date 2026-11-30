-- RT-0711: time-boxed mutes of alerts per project + tenant/branch (+ optional signal), with a reason.
-- fileAlert (product hook and the hub's signal sweep) skips a matching warning/critical alert while expires_at is in the
-- future, counting it in hits/last_hit_at instead of opening or commenting on an incident. Expired rows stay for history.
CREATE TABLE signal_mutes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (id),
  tenant TEXT NOT NULL,
  signal TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ended_at TEXT NOT NULL DEFAULT '',
  ended_by TEXT NOT NULL DEFAULT '',
  hits INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_signal_mutes_active ON signal_mutes (project_id, expires_at);
