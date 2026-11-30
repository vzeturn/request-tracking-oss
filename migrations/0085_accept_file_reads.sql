-- RT-0395 (ADR 0089): files the acceptance assistant opened with read_attachment in a check, and the estimated share
-- of the check's AI cost their content took (USD; already inside cost_usd, never added to it). Additive only.
ALTER TABLE accept_checks ADD COLUMN file_reads INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accept_checks ADD COLUMN file_read_usd REAL NOT NULL DEFAULT 0;
