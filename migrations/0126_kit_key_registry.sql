-- RT-1119: key registry. One descriptive row per (project, kit name): what the key is, never its value.
-- The sweep ledger (kit_key_meta, RT-1083) keeps expiry and probe status; find_key joins the two.
CREATE TABLE IF NOT EXISTS kit_key_registry (
  project_id  TEXT NOT NULL,
  name        TEXT NOT NULL,
  provider    TEXT NOT NULL DEFAULT '',
  account_id  TEXT NOT NULL DEFAULT '',
  resource    TEXT NOT NULL DEFAULT '',
  purpose     TEXT NOT NULL DEFAULT '',
  scope       TEXT NOT NULL DEFAULT '',
  used_by     TEXT NOT NULL DEFAULT '',
  used_where  TEXT NOT NULL DEFAULT '',
  check_how   TEXT NOT NULL DEFAULT '',
  issued_by   TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT '',
  updated_by  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (project_id, name)
);
-- Cloudflare account id -> label and roles (Access, R2, Workers...), so nobody guesses the account.
CREATE TABLE IF NOT EXISTS cf_accounts (
  account_id TEXT PRIMARY KEY,
  label      TEXT NOT NULL DEFAULT '',
  roles      TEXT NOT NULL DEFAULT '',
  note       TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
