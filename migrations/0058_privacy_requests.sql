-- Personal data rights (RT-0367 E5): every export and every deletion request of a person is recorded here.
-- The row is the audit trail; closing a request keeps it and stamps closed_at.
CREATE TABLE privacy_requests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_email TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('export', 'deletion')),
  status     TEXT NOT NULL DEFAULT 'open',
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  closed_at  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX privacy_requests_user ON privacy_requests (user_email, kind, status);
-- One open deletion request per person, enforced by the database.
CREATE UNIQUE INDEX privacy_requests_one_open_deletion ON privacy_requests (user_email) WHERE kind = 'deletion' AND status = 'open';
