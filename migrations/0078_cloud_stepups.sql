-- RT-0514 (owner 2026-11-21): a cloud session reads only its own project's kit, and the tools that widen or keep
-- access (set_approval_policy, set_cloud_kit, handover_project of the console channel, request_capability) need a
-- one-tap confirmation by the owner first. One row per asked call: the arguments stay sealed with the ops vault key
-- (they may carry key values), args_hash lets a retried call find its pending row, and the owner's tap on the request
-- ("Cho phép #id" / "Từ chối #id") decides it. A confirmation runs once.
CREATE TABLE IF NOT EXISTS cloud_stepups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  tool        TEXT NOT NULL,
  project_id  TEXT NOT NULL DEFAULT '',
  args_hash   TEXT NOT NULL,
  args_cipher TEXT NOT NULL,
  summary     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'used', 'denied')),
  created_at  TEXT NOT NULL,
  decided_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_cloud_stepups_request ON cloud_stepups (request_id, status);
