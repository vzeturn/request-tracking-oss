-- RT-0605 (ADR 0095): cloud lead sessions push the AI of their own Claude Code transcripts through
-- POST /api/ingest/cloud-ai-usage, authenticated by their dispatch token. The rows land in ai_session_usage with
-- machine 'cloud-a1' / 'cloud-a2' (the account of the token); this table ties a session to the requests it worked, so
-- the 8-hour rollup can split a session's measured AI evenly over them. Only requests handed to that account in a
-- dispatch batch are accepted, so dispatch_batches now records the account that took the batch ('' before this change).
CREATE TABLE IF NOT EXISTS ai_session_requests (
  session_id TEXT NOT NULL,
  request_id INTEGER NOT NULL REFERENCES requests (id),
  account    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, request_id)
);
CREATE INDEX IF NOT EXISTS ai_session_requests_request ON ai_session_requests (request_id);

ALTER TABLE dispatch_batches ADD COLUMN account TEXT NOT NULL DEFAULT '';
