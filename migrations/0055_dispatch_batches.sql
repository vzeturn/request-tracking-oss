-- Lead sessions (RT-0362, ADR 0061): the dispatcher hands one cloud session a batch of a project's requests that do not
-- conflict. Each request keeps its own claim and pass; the batch only ties them to one session. A request belongs to at
-- most one active batch; a later grant or a release clears `active`.
CREATE TABLE dispatch_batches (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (id),
  created_at TEXT NOT NULL
);
CREATE TABLE batch_items (
  batch_id    INTEGER NOT NULL REFERENCES dispatch_batches (id),
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  active      INTEGER NOT NULL DEFAULT 1,
  released_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (batch_id, request_id)
);
CREATE INDEX idx_batch_items_request ON batch_items (request_id, active);

-- Independent review results per request: each review round a lead session records (verdict, round number, reviewer).
CREATE TABLE request_reviews (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES requests (id),
  verdict    TEXT NOT NULL CHECK (verdict IN ('pass', 'fail')),
  rounds     INTEGER NOT NULL CHECK (rounds >= 1),
  reviewer   TEXT NOT NULL DEFAULT '',
  findings   TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_request_reviews_request ON request_reviews (request_id, id);
