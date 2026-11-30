-- RT-1122: why the dispatcher did not hand out a scheduled request that fell due. One row per request, kept while it
-- stays overdue and untaken: the latest reason code, how many rounds in a row skipped it, and when. Removed once taken.
CREATE TABLE IF NOT EXISTS dispatch_skips (
  request_id INTEGER PRIMARY KEY,
  reason     TEXT NOT NULL,
  streak     INTEGER NOT NULL DEFAULT 1,
  first_at   TEXT NOT NULL,
  last_at    TEXT NOT NULL
);
