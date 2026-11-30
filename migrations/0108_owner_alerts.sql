-- RT-0866 (ADR 0117): what the owner is told, and only that. Each row comes from one playbook
-- (src/services/ownerAlerts.ts): a 'handling' row says what the AI is doing about it, an 'action' row says what the
-- owner must do, a 'done' row says it is finished. tier: info (read-once toast), owner (toast + phone push),
-- high (toast + push + sound). Silent playbooks never write a row.
-- `dedupe` keeps one open row per cause (e.g. 'incident:812'); `settled_at` marks the handling/action row finished.
CREATE TABLE owner_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL DEFAULT 0,
  playbook TEXT NOT NULL,
  tier TEXT NOT NULL,
  phase TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  runbook TEXT NOT NULL DEFAULT '',
  dedupe TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  settled_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_owner_alerts_created ON owner_alerts (created_at);
CREATE INDEX idx_owner_alerts_open ON owner_alerts (dedupe, settled_at);

-- Read-once: a toast an owner has seen is never shown to that owner again.
CREATE TABLE owner_alert_reads (
  alert_id INTEGER NOT NULL REFERENCES owner_alerts (id),
  user_email TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (alert_id, user_email)
);
