-- RT-0678: every change of an account's dispatch mode (active / paused) with who and why. The current mode itself
-- lives in settings (account_mode_<name>), so the dispatcher reads it with one lookup.
CREATE TABLE account_mode_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  mode TEXT NOT NULL,
  until TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  set_by TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX account_mode_log_account ON account_mode_log (account, id DESC);
