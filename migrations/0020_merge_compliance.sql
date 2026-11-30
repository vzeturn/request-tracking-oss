-- ADR 0020: duplicates are folded into one request, and the pre-review checks compliance.
ALTER TABLE requests ADD COLUMN merged_into INTEGER REFERENCES requests (id);
ALTER TABLE triage ADD COLUMN duplicate_of INTEGER;
ALTER TABLE triage ADD COLUMN covers_more INTEGER NOT NULL DEFAULT 0;
ALTER TABLE triage ADD COLUMN compliance TEXT NOT NULL DEFAULT '';
ALTER TABLE triage ADD COLUMN compliance_note TEXT NOT NULL DEFAULT '';
