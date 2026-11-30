-- RT-0396: evidence per acceptance criterion on a delivery, people's corrections of the AI acceptance check per
-- criterion, and an access log of opened attachments (evidence pictures may show personal data; PDPL 2025, ND 356/2025).
ALTER TABLE requests ADD COLUMN evidence_items TEXT NOT NULL DEFAULT '';

CREATE TABLE accept_overrides (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  check_id    INTEGER NOT NULL REFERENCES accept_checks (id),
  idx         INTEGER NOT NULL,
  decision    TEXT NOT NULL CHECK (decision IN ('met', 'not_met', 'dismissed', 'cleared')),
  note        TEXT NOT NULL DEFAULT '',
  actor       TEXT NOT NULL,
  actor_kind  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX accept_overrides_check ON accept_overrides (check_id, idx, id);

-- One row per file, person and hour: who opened which evidence file, without a row per byte-range request.
CREATE TABLE file_access (
  attachment_id TEXT NOT NULL,
  request_id    INTEGER,
  actor_id      TEXT NOT NULL,
  actor_name    TEXT NOT NULL,
  hour          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE (attachment_id, actor_id, hour)
);
CREATE INDEX file_access_request ON file_access (request_id, created_at);
