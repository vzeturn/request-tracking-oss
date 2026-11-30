-- Acceptance check (ADR 0068): a check whose evidence did not change since the last finished one keeps that verdict
-- instead of calling the AI; the first round runs on the cheap model and escalates only when a criterion is ambiguous.
-- evidence_hash = fingerprint of what the check read (src/services/acceptFingerprint.ts); verdict_json = the verdict kept.
ALTER TABLE accept_checks ADD COLUMN evidence_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE accept_checks ADD COLUMN verdict_json TEXT;
ALTER TABLE accept_checks ADD COLUMN reused_from INTEGER;
ALTER TABLE accept_checks ADD COLUMN first_model TEXT NOT NULL DEFAULT '';
ALTER TABLE accept_checks ADD COLUMN escalation TEXT NOT NULL DEFAULT '';
CREATE INDEX accept_checks_evidence ON accept_checks (request_id, evidence_hash);
