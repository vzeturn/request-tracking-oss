-- Signed evidence bundles (RT-0517, ADR 0075): one per deploy (provenance + SBOM) and one per delivery. The signed
-- envelope (DSSE, Ed25519 key of the hub) lives in R2 under r2_key; the row is the index and the access path.
CREATE TABLE IF NOT EXISTS evidence_bundles (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('deploy', 'delivery')),
  project_id  TEXT NOT NULL,
  -- The request a delivery bundle belongs to; NULL for a deploy (its requests are in evidence_links).
  request_id  INTEGER REFERENCES requests (id),
  commit_sha  TEXT NOT NULL DEFAULT '',
  -- sha256 (hex) of the signed payload bytes, so a copy of the envelope can be matched to its row.
  digest      TEXT NOT NULL,
  key_id      TEXT NOT NULL,
  r2_key      TEXT NOT NULL,
  -- R2 key of the CycloneDX SBOM of a deploy; '' for a delivery.
  sbom_key    TEXT NOT NULL DEFAULT '',
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_project_kind ON evidence_bundles (project_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_evidence_request ON evidence_bundles (request_id);

-- Which requests a bundle speaks for: the delivered request, or every request a deploy shipped.
CREATE TABLE IF NOT EXISTS evidence_links (
  bundle_id   TEXT NOT NULL REFERENCES evidence_bundles (id),
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  PRIMARY KEY (bundle_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_evidence_links_request ON evidence_links (request_id);
