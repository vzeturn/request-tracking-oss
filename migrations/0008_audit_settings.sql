-- A request the team closed by its own check may be drawn for a random cross-check by the owner or the partner:
-- '' = not drawn, 'pending' = waiting for that check, 'passed' / 'failed' = its outcome.
ALTER TABLE requests ADD COLUMN audit TEXT NOT NULL DEFAULT '';

-- Small operational facts the Worker keeps between runs (last watcher check-in, digest already sent today).
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
