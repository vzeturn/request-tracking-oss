-- RT-0425: the hub measures Fly cloud cost itself every 8 hours instead of waiting for the iMac's calculator.

-- Running minutes per machine per 8-hour window, read from Fly's own metrics (source 'measured'), or assumed from
-- the machine's state for windows older than Fly keeps metrics (source 'estimate'). One row per window and machine,
-- written once: a window is never measured twice.
CREATE TABLE IF NOT EXISTS cloud_usage (
  slot TEXT NOT NULL,                 -- YYYY-MM-DDTHH, Vietnam time (00, 08 or 16)
  month TEXT NOT NULL,                -- YYYY-MM of the window
  fly_org TEXT NOT NULL,
  app TEXT NOT NULL,
  instance TEXT NOT NULL,             -- Fly machine id
  minutes INTEGER NOT NULL,
  cpus REAL NOT NULL,
  mem_gb REAL NOT NULL,
  cpu_kind TEXT NOT NULL DEFAULT 'shared',
  region TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'measured',
  measured_at TEXT NOT NULL,
  PRIMARY KEY (slot, app, instance)
);
CREATE INDEX IF NOT EXISTS cloud_usage_month ON cloud_usage (month, app);

-- The month's cloud lines as the hub last computed them (JSON array of statement-shaped lines with an org each).
CREATE TABLE IF NOT EXISTS cloud_costs (
  month TEXT PRIMARY KEY,
  lines TEXT NOT NULL,
  total_usd REAL NOT NULL,
  total_vnd INTEGER NOT NULL,
  measured_at TEXT NOT NULL
);

-- Apps the infra review and the cost lines did not know about yet.
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'shiftwork-api', 'personal', 'acme-shiftwork', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-shiftwork');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'shiftwork-web', 'personal', 'acme-shiftwork', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-shiftwork');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'shiftwork-db', 'personal', 'acme-shiftwork', 'db' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-shiftwork');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'wifi-hub', 'personal', 'wifi-hub', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'wifi-hub');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'wifi-hub-db', 'personal', 'wifi-hub', 'db' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'wifi-hub');
INSERT OR IGNORE INTO infra_apps (app, fly_org, project_id, role) SELECT 'acme-inventory', 'app-151', 'acme-inventory', 'app' WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-inventory');
