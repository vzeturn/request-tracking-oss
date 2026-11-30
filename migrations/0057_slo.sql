-- Per-minute request counters behind the SLO and burn-rate alerts (RT-0367, docs/SLO.md).
CREATE TABLE slo_minutes (
  minute TEXT PRIMARY KEY,
  total INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  slow INTEGER NOT NULL DEFAULT 0
);
