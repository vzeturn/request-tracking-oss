-- Several machines run the watcher, each with its own AI plan (ADR 0022).
CREATE TABLE IF NOT EXISTS machines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  free_units REAL NOT NULL DEFAULT 0,
  weekly_pct REAL,
  projects TEXT NOT NULL DEFAULT '[]',
  alerted INTEGER NOT NULL DEFAULT 0,
  seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- The machine that holds a request, until claim_until; another machine leaves it alone meanwhile.
ALTER TABLE requests ADD COLUMN claimed_by TEXT NOT NULL DEFAULT '';
ALTER TABLE requests ADD COLUMN claim_until TEXT NOT NULL DEFAULT '';
