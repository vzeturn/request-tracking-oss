-- Capability supply (system-wide): a session (cloud or iMac) that lacks a key or a key file names it here instead of
-- parking its request on a person. The iMac watcher supplies every open need from its own sources into the project's
-- cloud kit, for all projects, and the request resumes by itself; only what no source has goes to the owner.
CREATE TABLE capability_needs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  project_id  TEXT NOT NULL REFERENCES projects (id),
  kind        TEXT NOT NULL CHECK (kind IN ('secret', 'file')),
  name        TEXT NOT NULL,
  hint        TEXT NOT NULL DEFAULT '',
  why         TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'supplied', 'unavailable')),
  note        TEXT NOT NULL DEFAULT '',
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX capability_needs_open ON capability_needs (status, id);
CREATE INDEX capability_needs_request ON capability_needs (request_id);
