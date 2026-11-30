-- RT-1045 (ADR 0135): bandit routing on top of routeWork(). One row per routing decision: the context the bandit saw
-- (project, request type, pre-review tier, module), the rule route it started from (the safety floor), the arm it chose
-- and the per-arm scores it chose by, so the next decisions can learn from the outcome ledger (dispatch_outcomes) by context.
-- `mode` is 'thompson' (sampled the lowest estimated cost per first-accepted request), 'explore' (random arm, the
-- bandit.explore rate) or 'rule' (the bandit stood aside: no account, no arm allowed, or the ledger could not be read).
-- `locked` is 1 when the floor was fixed (money/security/legal text, compliance, hard/critical/frontier tier, elevated project).
CREATE TABLE IF NOT EXISTS bandit_decisions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  project_id  TEXT NOT NULL,
  req_type    TEXT NOT NULL DEFAULT '',
  pre_tier    TEXT NOT NULL DEFAULT '',
  module      TEXT NOT NULL DEFAULT '',
  account     TEXT NOT NULL DEFAULT '',
  tier        TEXT NOT NULL,
  rule_model  TEXT NOT NULL,
  rule_effort TEXT NOT NULL,
  model       TEXT NOT NULL,
  effort      TEXT NOT NULL,
  mode        TEXT NOT NULL DEFAULT 'rule',
  locked      INTEGER NOT NULL DEFAULT 0,
  scores      TEXT NOT NULL DEFAULT '[]',
  decided_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bandit_decisions_request ON bandit_decisions (request_id, id);
CREATE INDEX IF NOT EXISTS idx_bandit_decisions_decided ON bandit_decisions (decided_at);
