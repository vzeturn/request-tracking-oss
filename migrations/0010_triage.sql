-- What the AI pre-review made of a request before the owner decides: one row per reading of a request
-- (a request is read again when its content changes, at most three times). `state` is 'running' while the
-- model is asked, then 'ok', 'refused' or 'failed'. Cost is kept per row so the monthly cap is a SUM.
CREATE TABLE triage (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id         INTEGER NOT NULL REFERENCES requests(id),
  request_updated_at TEXT NOT NULL,
  state              TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'ok', 'refused', 'failed')),
  attempts           INTEGER NOT NULL DEFAULT 1,
  model              TEXT NOT NULL DEFAULT '',
  summary            TEXT NOT NULL DEFAULT '',
  completeness       TEXT NOT NULL DEFAULT '',
  questions          TEXT NOT NULL DEFAULT '[]',
  suggested_type     TEXT NOT NULL DEFAULT '',
  suggested_priority TEXT NOT NULL DEFAULT '',
  tier               TEXT NOT NULL DEFAULT '',
  estimate_hours     REAL,
  related            TEXT NOT NULL DEFAULT '[]',
  risks              TEXT NOT NULL DEFAULT '',
  recommendation     TEXT NOT NULL DEFAULT '',
  reason             TEXT NOT NULL DEFAULT '',
  asked              INTEGER NOT NULL DEFAULT 0,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  cost_usd           REAL NOT NULL DEFAULT 0,
  error              TEXT NOT NULL DEFAULT '',
  created_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX triage_request_reading ON triage (request_id, request_updated_at);
CREATE INDEX triage_created ON triage (created_at);
