-- RT-0321 (ADR 0055): one customer registry for every project. A customer (e.g. Blue Bay Resort) is kept once here
-- with a detailed business profile; each project's tenant links to it, so projects read the same facts instead of
-- keeping their own copy. profile and sources are JSON (fields listed in src/services/customers.ts).
CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  org TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  profile TEXT NOT NULL DEFAULT '{}',
  sources TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'confirmed',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS customer_links (
  project_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  customer_id TEXT NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  tenant_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, tenant_id)
);
CREATE INDEX IF NOT EXISTS customer_links_customer ON customer_links (customer_id);
