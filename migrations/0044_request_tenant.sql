-- RT-0271: the customer (tenant) of a SaaS project a request is about; optional, set at creation.
ALTER TABLE requests ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
ALTER TABLE requests ADD COLUMN tenant_name TEXT NOT NULL DEFAULT '';
