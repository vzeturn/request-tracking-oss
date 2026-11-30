-- Options the waited-on person can pick with one tap (JSON array, '' when none), and the note a session leaves
-- for whoever continues the work.
ALTER TABLE requests ADD COLUMN waiting_options TEXT NOT NULL DEFAULT '';
ALTER TABLE requests ADD COLUMN handoff_note TEXT NOT NULL DEFAULT '';
ALTER TABLE requests ADD COLUMN handoff_at TEXT NOT NULL DEFAULT '';
