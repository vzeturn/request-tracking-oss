-- RT-0476: what each cloud-delivered request took, so lead briefs and the owner's metrics work from measured numbers.
-- One row per request (a later re-delivery after a reopen replaces it): minutes from the grant of its cloud pass to
-- the delivery, and the review rounds it needed.
CREATE TABLE IF NOT EXISTS cloud_effort (
  request_id    INTEGER PRIMARY KEY REFERENCES requests (id),
  project_id    TEXT NOT NULL,
  minutes       INTEGER NOT NULL,
  review_rounds INTEGER NOT NULL DEFAULT 0,
  reviewer      TEXT NOT NULL DEFAULT '',
  delivered_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cloud_effort_project ON cloud_effort (project_id, delivered_at);
