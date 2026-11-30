-- Project map (RT-1166): a structured, versioned map of each active project (modules, tables, APIs, MCP, hosts, keys by name,
-- links between projects, sensitive areas) plus the weekly self-assessment score. The map is written by project sessions from
-- the code and the handover; the hub measures its freshness and coverage and loads the relevant part into every brief.
CREATE TABLE project_maps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (id),
  version    INTEGER NOT NULL,
  map        TEXT NOT NULL,
  commit_sha TEXT NOT NULL DEFAULT '',
  coverage   INTEGER NOT NULL DEFAULT 0,
  built_by   TEXT NOT NULL DEFAULT '',
  built_at   TEXT NOT NULL,
  UNIQUE (project_id, version)
);
CREATE INDEX idx_project_maps_latest ON project_maps (project_id, version DESC);

CREATE TABLE project_scorecards (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (id),
  week       TEXT NOT NULL,
  score      INTEGER NOT NULL,
  parts      TEXT NOT NULL,
  filed      TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE (project_id, week)
);
