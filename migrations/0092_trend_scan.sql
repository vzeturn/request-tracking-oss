-- RT-0522 (ADR 0097): one sample per metric and Vietnam day, written by the daily trend scanner (src/services/trendScan.ts).
-- value NULL = the hub could not read the metric that day (no binding, no token, a quiet day); `note` says why.
-- Rows older than 90 days are deleted by the scanner. Small table (8 metrics x 90 days), so the primary key is the only index.
CREATE TABLE IF NOT EXISTS trend_samples (
  metric   TEXT NOT NULL,
  day      TEXT NOT NULL,              -- YYYY-MM-DD, Vietnam time
  value    REAL,
  note     TEXT NOT NULL DEFAULT '',
  taken_at TEXT NOT NULL,
  PRIMARY KEY (metric, day)
);
