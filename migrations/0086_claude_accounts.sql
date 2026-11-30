-- RT-0551 (ADR 0090): the owner's Claude accounts as the account bar shows them. One row per account ('1', '2'):
-- the last 5-hour / 7-day reading a machine's status line pushed (POST /api/ingest/claude-limits) and the billing
-- date the owner sets by hand (no API gives it). `plan` is a display fallback for an account the hub has no routine
-- for; the hub's own ROUTINE_PLAN / ROUTINE_PLAN_2 win. Additive only.
CREATE TABLE IF NOT EXISTS claude_accounts (
  account TEXT PRIMARY KEY CHECK (account IN ('1', '2')),
  label TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL DEFAULT '',
  billing_day INTEGER CHECK (billing_day IS NULL OR billing_day BETWEEN 1 AND 31),
  billing_date TEXT,
  five_hour_pct REAL,
  five_hour_resets_at TEXT,
  seven_day_pct REAL,
  seven_day_resets_at TEXT,
  reading_at TEXT,
  machine TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
