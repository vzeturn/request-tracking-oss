-- RT-1440 (ADR 0154): evidence the hub gathers by itself for a delivery (PR/commit, deploy, post-release watch, tests,
-- work log, AI check), one snapshot per request for its current delivery. `items_json` is the list of
-- { key, state, detail, link? } items; `complete` = no item missing, pending or failed, so the request may be accepted
-- on its own (auto_accept, setting auto_accept_evidence). Expand-only: a new table nothing old reads.
CREATE TABLE IF NOT EXISTS auto_evidence (
  request_id   INTEGER PRIMARY KEY REFERENCES requests (id),
  delivered_at TEXT NOT NULL,
  items_json   TEXT NOT NULL,
  complete     INTEGER NOT NULL DEFAULT 0 CHECK (complete IN (0, 1)),
  collected_at TEXT NOT NULL
);
