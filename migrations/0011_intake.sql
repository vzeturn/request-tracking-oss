-- One row per turn of the AI intake assistant (voice/text conversation that drafts a request). Kept for the
-- per-person daily limit and for cost visibility; the conversation itself lives in the browser until a request is sent.
CREATE TABLE intake_turns (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  actor         TEXT NOT NULL,
  model         TEXT NOT NULL,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);
CREATE INDEX intake_turns_actor_day ON intake_turns (actor, created_at);
