-- RT-0864 (ADR 0115): one decision card per permission ask of a cloud session (request_imac_access, request_capability,
-- set_waiting owner on access). `ask` is the DecisionAsk JSON (question, header, options with risk and the recommended
-- one, multi-select, analysis); `context` keeps what applying an answer needs (missing permissions, why, project).
-- tier 'hub' = within the AI hub's autonomy, answered at once with the recommended option; 'owner' = waits for the owner.
-- status: open (waiting for an answer), answered, closed (answered elsewhere or replaced by a newer ask).
CREATE TABLE decision_asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES requests (id),
  source TEXT NOT NULL,
  ask TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL,
  tier_reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  answer TEXT NOT NULL DEFAULT '',
  answered_by TEXT NOT NULL DEFAULT '',
  discord_channel_id TEXT NOT NULL DEFAULT '',
  discord_message_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  answered_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_decision_asks_request ON decision_asks (request_id, status);

-- Owner pings (RT-0864 addendum): a request waiting on the owner is re-pinged by the cron by urgency (urgent/critical:
-- every 15 min, at most 4; high: once after 1 h; normal: none, the digest carries it). One row per wait episode:
-- `episode` is the id of the 'waiting' event that started the wait, so a new wait starts again from zero.
CREATE TABLE owner_pings (
  request_id INTEGER NOT NULL REFERENCES requests (id),
  episode INTEGER NOT NULL,
  pings INTEGER NOT NULL DEFAULT 0,
  last_ping_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (request_id, episode)
);
