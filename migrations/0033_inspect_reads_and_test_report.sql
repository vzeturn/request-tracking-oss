-- RT-0193 (ADR 0037): the automated test report of the latest delivery, and the audit log of every evidence read the
-- read-only inspection console serves (one row per read; request_id has no foreign key so probes of unknown ids are kept).
ALTER TABLE requests ADD COLUMN test_report TEXT;

CREATE TABLE IF NOT EXISTS inspect_reads (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    INTEGER NOT NULL,
  tool          TEXT NOT NULL,
  attachment_id TEXT,
  actor         TEXT NOT NULL DEFAULT 'inspect',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inspect_reads_request ON inspect_reads (request_id, created_at);
