-- What the AI knows about each project (ADR 0017): a summary curated by the project's own sessions and a snapshot of
-- the repository pushed by the watcher whenever HEAD moves. Read by the pre-review; never shown to partners.
CREATE TABLE project_knowledge (
  project_id          TEXT PRIMARY KEY REFERENCES projects (id),
  summary             TEXT NOT NULL DEFAULT '',
  summary_updated_at  TEXT,
  summary_updated_by  TEXT NOT NULL DEFAULT '',
  snapshot            TEXT NOT NULL DEFAULT '',
  commit_sha          TEXT NOT NULL DEFAULT '',
  snapshot_updated_at TEXT
);

-- Who set the planned delivery date: '' nobody, 'ai' the scheduler (it may move it), 'manual' a person or a session
-- (the scheduler leaves it alone).
ALTER TABLE requests ADD COLUMN planned_by TEXT NOT NULL DEFAULT '';
UPDATE requests SET planned_by = 'manual' WHERE planned_date IS NOT NULL;

-- The pre-review now also judges severity of bugs and applies its classification itself.
ALTER TABLE triage ADD COLUMN suggested_severity TEXT NOT NULL DEFAULT '';
ALTER TABLE triage ADD COLUMN applied TEXT NOT NULL DEFAULT '';
