-- ADR 0028 (RT-0171): the AI may approve routine requests on the owner's behalf, per project, when the owner turns it on.
-- The pre-review says whether a request is for the owner alone (money, security, permissions, deploys, customer data,
-- legal, strategy). NULL = a reading made before this column existed, which never qualifies.
ALTER TABLE triage ADD COLUMN owner_only INTEGER;
ALTER TABLE triage ADD COLUMN owner_only_reason TEXT NOT NULL DEFAULT '';
-- What the auto-approval decided on this reading: {"approved": bool, "reasons": [...]}; '' = not evaluated.
ALTER TABLE triage ADD COLUMN auto_decision TEXT NOT NULL DEFAULT '';

-- One row per project; no row = off with the defaults below. tiers and exclude_types are comma-separated lists.
CREATE TABLE approval_policy (
  project_id    TEXT PRIMARY KEY REFERENCES projects (id),
  enabled       INTEGER NOT NULL DEFAULT 0,
  tiers         TEXT NOT NULL DEFAULT 'simple,standard',
  max_hours     REAL NOT NULL DEFAULT 8,
  exclude_types TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL,
  updated_by    TEXT NOT NULL
);
