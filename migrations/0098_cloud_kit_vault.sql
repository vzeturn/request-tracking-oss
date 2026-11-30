-- RT-0653 slice 2 (ADR 0101 amendment): dl-vault becomes the write side of project kits. cloud_kits stays the index
-- (names, updated_by/at) and still gates whether a kit exists; cipher = '' means the value is held in Vault at
-- kv/projects/<project_id>/kit, and kit_sha256 is the digest every read checks against. A cipher that is not empty is a
-- D1-sealed kit as before (kit_sha256 NULL).
ALTER TABLE cloud_kits ADD COLUMN kit_sha256 TEXT;

-- cloud_kit_log gains the action 'strip_d1' (vault_strip_d1_kits). The CHECK list is part of the table, so it is rebuilt
-- with the same columns as 0047 (no later ALTER), every row copied with its id; nothing references this table.
CREATE TABLE cloud_kit_log_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (id),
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
