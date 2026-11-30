-- One invoice per month, frozen at the moment it is issued so later edits never change what was sent.
CREATE TABLE invoices (
  month TEXT PRIMARY KEY,
  number TEXT NOT NULL,
  total_vnd INTEGER NOT NULL,
  payload TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  issued_by TEXT NOT NULL,
  emailed_at TEXT,
  email_error TEXT
);
