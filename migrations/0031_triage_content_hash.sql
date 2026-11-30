-- RT-0175: a reading remembers the hash of what the requester wrote, so a request touched without new content
-- (type or priority changed) keeps its earlier verdict instead of paying for a new reading.
ALTER TABLE triage ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
