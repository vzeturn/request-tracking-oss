-- RT-1012 (ADR 0070 amendment): the signal sweep also reads the Fly logs of the apps registered for a watched project.
-- The sweep reuses infra_apps (roles app and demo); the PMS cloud-test API is the first source. Production PMS apps are
-- added the same way: INSERT INTO infra_apps (app, fly_org, project_id, role) VALUES ('<fly app>', '<org>', 'sea-pms', 'app').
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'acme-pms-cloudtest', 'app-151', 'sea-pms', 'demo' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'sea-pms');
