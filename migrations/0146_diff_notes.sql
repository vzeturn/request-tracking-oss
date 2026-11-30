-- RT-1535 (Orca F1): line notes on a delivered diff. The owner or the partner writes a note on a
-- changed line of the current delivery; "Send notes" turns the open ones into one rework brief that reopens the request.
-- Behind the setting orca_f1_enabled (an ISO instant: on until then; no row = off).
-- D1 is SQLite and has no lock_timeout: this migration only creates new tables and an index (IF NOT EXISTS), so it takes
-- no lock on any existing table.
CREATE TABLE IF NOT EXISTS diff_notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  -- events.id of the action:deliver event the note was written on.
  delivery_id INTEGER NOT NULL,
  file        TEXT NOT NULL,
  line        INTEGER NOT NULL CHECK (line > 0),
  -- new: a line of the delivered version (added or context); old: a line the delivery removed.
  side        TEXT NOT NULL CHECK (side IN ('old', 'new')),
  body        TEXT NOT NULL,
  author      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  -- Put into a rework brief; such a note is not sent again.
  sent_at     TEXT,
  -- The next delivery removed the line outright: the note stays, marked outdated.
  outdated_at TEXT,
  -- The next delivery rewrote the line, or a person marked it done.
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_diff_notes_request_delivery ON diff_notes (request_id, delivery_id);

-- The unified diff of one delivery (redacted before storage), attached by the delivering agent or the owner.
CREATE TABLE IF NOT EXISTS delivery_diffs (
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  delivery_id INTEGER NOT NULL,
  diff        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (request_id, delivery_id)
);
