-- Chat intake (RT-0369, ADR 0063): a conversation that drafts a request, kept so the requester and the owner can read
-- how a request created through the chat came about. One row per conversation; `request_id` is the request it created
-- (the source mark), `content_hash` the normalised title + description used to block duplicates for 10 minutes.
CREATE TABLE chat_sessions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  user_email         TEXT NOT NULL,
  user_name          TEXT NOT NULL DEFAULT '',
  org                TEXT NOT NULL DEFAULT '',
  transcript         TEXT NOT NULL DEFAULT '[]',
  draft              TEXT NOT NULL DEFAULT '',
  pending            TEXT NOT NULL DEFAULT '',
  request_id         INTEGER REFERENCES requests (id),
  content_hash       TEXT NOT NULL DEFAULT '',
  request_created_at TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX chat_sessions_user_created ON chat_sessions (user_email, request_created_at);
CREATE INDEX chat_sessions_request ON chat_sessions (request_id);

-- One row per chat turn (answered or refused): the per-person daily turn limit and the feature's own daily AI cap.
CREATE TABLE chat_turns (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES chat_sessions (id),
  user_email TEXT NOT NULL,
  outcome    TEXT NOT NULL,
  model      TEXT NOT NULL DEFAULT '',
  cost_usd   REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX chat_turns_user_day ON chat_turns (user_email, created_at);
CREATE INDEX chat_turns_day ON chat_turns (created_at);
