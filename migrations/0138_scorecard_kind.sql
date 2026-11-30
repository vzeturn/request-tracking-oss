-- RT-1407 slice 2 (ADR 0152): project_scorecards holds a second weekly score, the demo rubric 100 (kind 'demo'), beside the
-- project-map self-assessment of RT-1166 (kind 'map'). The UNIQUE key is part of the table, so it is rebuilt with the same
-- columns as 0129 plus kind, every row copied with its id as 'map'; nothing references this table. score may be NULL: a
-- demo week whose crawl loaded no page is kept as unmeasured, never as a score of 0.
CREATE TABLE project_scorecards_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (id),
  week       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'map' CHECK (kind IN ('map', 'demo')),
  score      INTEGER,
  parts      TEXT NOT NULL,
  filed      TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE (project_id, week, kind)
);
INSERT INTO project_scorecards_new (id, project_id, week, kind, score, parts, filed, created_at)
SELECT id, project_id, week, 'map', score, parts, filed, created_at FROM project_scorecards;
DROP TABLE project_scorecards;
ALTER TABLE project_scorecards_new RENAME TO project_scorecards;
CREATE INDEX idx_project_scorecards_trend ON project_scorecards (kind, project_id, week DESC);
