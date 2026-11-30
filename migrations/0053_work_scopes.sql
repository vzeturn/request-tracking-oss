-- The files a cloud session will change for its request (RT-0354). Several sessions may work one project at once; a
-- session declares its paths before editing, and one whose paths overlap a live sibling's yields to it.
CREATE TABLE work_scopes (
  request_id  INTEGER PRIMARY KEY REFERENCES requests (id),
  project_id  TEXT NOT NULL REFERENCES projects (id),
  paths       TEXT NOT NULL,
  declared_at TEXT NOT NULL
);
CREATE INDEX idx_work_scopes_project ON work_scopes (project_id);
