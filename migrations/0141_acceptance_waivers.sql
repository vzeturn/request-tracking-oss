-- RT-1473 (ADR 0156): owner waivers of acceptance lines. Expand-only: one new table, nothing existing changes.
CREATE TABLE IF NOT EXISTS acceptance_waivers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id   INTEGER NOT NULL REFERENCES requests (id),
  delivered_at TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('ai_line', 'partner_check')),
  check_id     INTEGER,
  line         INTEGER,
  criterion    TEXT NOT NULL DEFAULT '',
  reason       TEXT NOT NULL,
  basis        TEXT NOT NULL CHECK (basis IN ('owner_actor', 'owner_mode', 'owner_comment')),
  basis_ref    TEXT NOT NULL DEFAULT '',
  actor        TEXT NOT NULL,
  actor_kind   TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acceptance_waivers_request ON acceptance_waivers (request_id, delivered_at);
