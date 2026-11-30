-- ADR 0021: investigation updates of an incident, written for the requester to pass on to their customer.
CREATE TABLE investigations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES requests (id),
  stage TEXT NOT NULL,
  findings TEXT NOT NULL,
  impact TEXT NOT NULL DEFAULT '',
  workaround TEXT NOT NULL DEFAULT '',
  customer_message TEXT NOT NULL DEFAULT '',
  eta TEXT NOT NULL,
  author TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX investigations_request ON investigations (request_id, id);
