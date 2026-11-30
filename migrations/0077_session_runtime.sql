-- RT-0508 (ADR 0077): the runtime that runs AI work sessions is a port. Per Vietnam day and runtime, how many session
-- starts were tried and how they ended, so the success rate of each path is measured.
CREATE TABLE IF NOT EXISTS runtime_stats (
  day      TEXT NOT NULL,
  runtime  TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  ok       INTEGER NOT NULL DEFAULT 0,
  failed   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, runtime)
);

-- The weekly drill of the fallback runtime: the hub files a small request only that runtime can take and records when
-- (and whether) a session finished it.
CREATE TABLE IF NOT EXISTS runtime_drills (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  runtime     TEXT NOT NULL,
  request_id  INTEGER REFERENCES requests (id),
  started_at  TEXT NOT NULL,
  finished_at TEXT NOT NULL DEFAULT '',
  outcome     TEXT NOT NULL DEFAULT '' CHECK (outcome IN ('', 'ok', 'failed')),
  latency_min REAL,
  detail      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS runtime_drills_started ON runtime_drills (started_at);
