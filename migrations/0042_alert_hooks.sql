-- RT-0269 (ADR 0046): products post their operational alerts to a per-project hub webhook instead of straight to
-- Discord. The hub forwards each alert to the project's Discord webhook unchanged and turns warnings and critical
-- alerts into incident requests, one per alert fingerprint while that request is open.
CREATE TABLE alert_hooks (
  project_id     TEXT PRIMARY KEY REFERENCES projects (id),
  key_hash       TEXT NOT NULL,
  forward_cipher TEXT NOT NULL DEFAULT '',
  updated_by     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE alert_incidents (
  project_id      TEXT NOT NULL REFERENCES projects (id),
  fingerprint     TEXT NOT NULL,
  request_id      INTEGER NOT NULL DEFAULT 0,
  count           INTEGER NOT NULL DEFAULT 1,
  first_at        TEXT NOT NULL,
  last_at         TEXT NOT NULL,
  last_comment_at TEXT NOT NULL,
  PRIMARY KEY (project_id, fingerprint)
);
CREATE INDEX idx_alert_incidents_first ON alert_incidents (project_id, first_at);
