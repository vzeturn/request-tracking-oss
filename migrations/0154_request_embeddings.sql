-- RT-1688 slice 2 and 5 (ADR 0174): semantic search over requests.
-- request_embeddings says which requests have a vector in the Vectorize index and for which text (content_hash), so
-- the cron only embeds what is new or changed. source_updated_at is the request's updated_at the row was made from.
-- embedding_usage adds up the embedding calls per month, model and purpose (index = storing requests, query = a
-- search), so the monthly embedding cost is on record beside the other AI costs.
-- Additive only: two new tables. D1 (SQLite) has no lock_timeout; nothing existing is touched.
CREATE TABLE IF NOT EXISTS request_embeddings (
  request_id        INTEGER PRIMARY KEY,
  content_hash      TEXT NOT NULL,
  model             TEXT NOT NULL,
  source_updated_at TEXT NOT NULL,
  embedded_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS embedding_usage (
  month      TEXT NOT NULL,
  model      TEXT NOT NULL,
  purpose    TEXT NOT NULL CHECK (purpose IN ('index', 'query')),
  calls      INTEGER NOT NULL DEFAULT 0,
  texts      INTEGER NOT NULL DEFAULT 0,
  tokens     INTEGER NOT NULL DEFAULT 0,
  cost_usd   REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (month, model, purpose)
);
