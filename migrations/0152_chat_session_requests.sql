-- RT-1690 (ADR 0063, revision 2026-11-30): one conversation with the chat assistant may create several requests.
-- chat_session_requests holds one row per draft of a conversation that was turned into a request: the row is inserted
-- first as a claim (request_id NULL) and gets its request once it exists, so a double click, two tabs or two
-- conversations cannot create one draft twice. The per-person daily create cap and the 10 minute duplicate block
-- (content_hash = normalised title + description) are counted on this table from now on.
-- chat_sessions.request_id / request_created_at / content_hash stay and keep describing the FIRST request of the
-- conversation, so the version still serving during a gradual deploy keeps working.
-- Additive only: a new table, its indexes and a back-fill of the conversations that already created a request.
-- D1 (SQLite) has no lock_timeout; chat_sessions is small, so the back-fill is one short statement.
CREATE TABLE IF NOT EXISTS chat_session_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL REFERENCES chat_sessions (id),
  user_email   TEXT NOT NULL,
  draft_key    TEXT NOT NULL,
  request_id   INTEGER REFERENCES requests (id),
  content_hash TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  UNIQUE (session_id, draft_key)
);
CREATE INDEX IF NOT EXISTS chat_session_requests_user_created ON chat_session_requests (user_email, created_at);
CREATE INDEX IF NOT EXISTS chat_session_requests_user_hash ON chat_session_requests (user_email, content_hash, created_at);
CREATE INDEX IF NOT EXISTS chat_session_requests_request ON chat_session_requests (request_id);

INSERT OR IGNORE INTO chat_session_requests (session_id, user_email, draft_key, request_id, content_hash, created_at)
SELECT id, user_email, 'd1', request_id, content_hash, COALESCE(request_created_at, updated_at)
  FROM chat_sessions WHERE request_id IS NOT NULL;
