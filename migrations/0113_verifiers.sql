-- RT-1050 slice A (ADR 0124): registry of automated verifiers per partner_check group (1-8).
CREATE TABLE verifiers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  partner_group  INTEGER NOT NULL CHECK (partner_group BETWEEN 1 AND 8),
  name           TEXT NOT NULL,
  project_id     TEXT NOT NULL,
  invocation     TEXT NOT NULL CHECK (invocation IN ('mcp', 'http', 'dl-agent')),
  target         TEXT NOT NULL,
  evidence_kinds TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (partner_group, name)
);
CREATE INDEX idx_verifiers_group ON verifiers (partner_group);
