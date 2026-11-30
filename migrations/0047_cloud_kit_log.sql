-- RT-0308: the hub's cloud kit is the primary key source. Every change and every read of a kit is logged (names only,
-- never values) so the owner sees who changed or pulled which key and when.
CREATE TABLE cloud_kit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (id),
  action     TEXT NOT NULL CHECK (action IN ('replace', 'merge', 'remove', 'pull', 'cloud_read')),
  names      TEXT NOT NULL,
  actor      TEXT NOT NULL,
  at         TEXT NOT NULL
);
CREATE INDEX cloud_kit_log_project ON cloud_kit_log (project_id, id DESC);
