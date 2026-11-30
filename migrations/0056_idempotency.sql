-- Idempotency keys (RT-0367): a client that retries log_work, an invoice issue or a delivery with the same key gets the
-- first result back instead of a second record. The scope is the operation plus the caller, so two callers never collide.
-- A row is 'pending' while the work runs and 'done' with the stored response after it; keys older than 24 h are pruned.
CREATE TABLE idempotency_keys (
  scope        TEXT NOT NULL,
  key          TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response     TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);
CREATE INDEX idx_idempotency_keys_created ON idempotency_keys (created_at);
