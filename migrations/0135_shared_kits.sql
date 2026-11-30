-- RT-1304 (ADR 0148): organisation-wide shared kits. A kit row may now belong to a shared scope instead of a project:
-- '_shared' (every project) or '_org-<org id>' (every project of that organisation). A session's kit is the shared
-- layers under the project's own kit, so one key lives in one place. The scope ids are not projects, so cloud_kits and
-- cloud_kit_log lose their foreign key to projects (the services check the id); columns and rows are unchanged, and
-- nothing references either table.
CREATE TABLE cloud_kits_new (
  project_id TEXT PRIMARY KEY,
  cipher     TEXT NOT NULL,
  names      TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  kit_sha256 TEXT
);
INSERT INTO cloud_kits_new (project_id, cipher, names, updated_by, updated_at, kit_sha256)
SELECT project_id, cipher, names, updated_by, updated_at, kit_sha256 FROM cloud_kits;
DROP TABLE cloud_kits;
ALTER TABLE cloud_kits_new RENAME TO cloud_kits;

CREATE TABLE cloud_kit_log_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('replace', 'merge', 'remove', 'pull', 'cloud_read', 'strip_d1')),
  names      TEXT NOT NULL,
  actor      TEXT NOT NULL,
  at         TEXT NOT NULL
);
INSERT INTO cloud_kit_log_new (id, project_id, action, names, actor, at)
SELECT id, project_id, action, names, actor, at FROM cloud_kit_log;
DROP TABLE cloud_kit_log;
ALTER TABLE cloud_kit_log_new RENAME TO cloud_kit_log;
CREATE INDEX cloud_kit_log_project ON cloud_kit_log (project_id, id DESC);
