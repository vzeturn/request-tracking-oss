-- RT-0659 (ADR 0102): a third Claude account (Pro, overflow). The CHECK list of claude_accounts is part of the table,
-- so it is rebuilt with '3' allowed: same columns, defaults and checks as 0086 (no later ALTER), every row copied.
-- No seed: rows appear when a reading or the owner's billing date arrives, as for accounts 1 and 2.
CREATE TABLE claude_accounts_new (
  account TEXT PRIMARY KEY CHECK (account IN ('1', '2', '3')),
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
INSERT INTO claude_accounts_new (account, label, plan, billing_day, billing_date, five_hour_pct, five_hour_resets_at,
  seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at)
SELECT account, label, plan, billing_day, billing_date, five_hour_pct, five_hour_resets_at,
  seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at FROM claude_accounts;
DROP TABLE claude_accounts;
ALTER TABLE claude_accounts_new RENAME TO claude_accounts;
