-- RT-1165 E: canary sessions. After a door or key change the hub wakes one probe session per Claude account; the session
-- runs lead.sh with RT_CANARY=<run_id>, checks the doors and GitHub, and reports pass or fail here. Names only, never a value.
CREATE TABLE IF NOT EXISTS account_canaries (
  run_id   TEXT NOT NULL,
  account  TEXT NOT NULL,
  reason   TEXT NOT NULL DEFAULT '',
  state    TEXT NOT NULL,            -- fired | passed | failed | fire_failed
  missing  TEXT NOT NULL DEFAULT '', -- failed checks (names)
  detail   TEXT NOT NULL DEFAULT '',
  fired_at TEXT NOT NULL,
  done_at  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, account)
);
CREATE INDEX IF NOT EXISTS idx_account_canaries_fired ON account_canaries (fired_at);
