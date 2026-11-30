-- ADR 0026: the hub reviews the projects' cloud infrastructure every day. Each Fly app is tied to the project that
-- runs it; `role` names the part in plain words for requests the partner reads (app names stay internal).
CREATE TABLE infra_apps (
  app        TEXT PRIMARY KEY,
  fly_org    TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects (id),
  role       TEXT NOT NULL DEFAULT 'app' CHECK (role IN ('app', 'db', 'backup', 'demo'))
);

-- One statement per app: D1 caps compound SELECTs. A project missing from this database is skipped.
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'app-arrival', 'app-151', 'acme-checkin', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-checkin');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'app-arrival-db', 'app-151', 'acme-checkin', 'db' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-checkin');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'app-membership-hub', 'app-151', 'harbor-membership', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'harbor-membership');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'app-membership-db', 'app-151', 'harbor-membership', 'db' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'harbor-membership');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'sea-pms-demo', 'app-151', 'sea-pms', 'demo' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'sea-pms');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'sea-pms-demo-sql', 'app-151', 'sea-pms', 'db' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'sea-pms');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'app-padorder-demo', 'app-151', 'pad-order', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'pad-order');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'demo-spa-hub', 'app-151', 'spa-membership', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'spa-membership');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'demo-spa-db', 'app-151', 'spa-membership', 'db' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'spa-membership');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'app-einvoice', 'app-151', 'acme-einvoice', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-einvoice');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'einvoice-db-prod', 'app-151', 'acme-einvoice', 'db' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-einvoice');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'einv-backup', 'app-151', 'acme-einvoice', 'backup' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-einvoice');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'sea-hl-hub', 'personal', 'channel-link-sync', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'channel-link-sync');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'sea-hl-db', 'personal', 'channel-link-sync', 'db' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'channel-link-sync');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'sea-hl-backup', 'personal', 'channel-link-sync', 'backup' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'channel-link-sync');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'storepos-hub', 'personal', 'store-pos', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'store-pos');
