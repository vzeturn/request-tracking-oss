-- RT-1407 slice 1 (ADR 0152): the demo registry (where each project's demo runs, how a TEST account signs in, by kit key
-- NAME only, which routes to visit; always read-only) and the pages scripts/demo-crawl/run.mjs measured each week.
CREATE TABLE project_demos (
  project_id TEXT PRIMARY KEY REFERENCES projects (id),
  spec       TEXT NOT NULL,
  read_only  INTEGER NOT NULL DEFAULT 1 CHECK (read_only = 1),
  enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE demo_crawl_pages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  week       TEXT NOT NULL,
  run_id     TEXT NOT NULL,
  runner     TEXT NOT NULL,
  route      TEXT NOT NULL,
  viewport   TEXT NOT NULL CHECK (viewport IN ('desktop', 'mobile')),
  login_ok   INTEGER NOT NULL CHECK (login_ok IN (0, 1)),
  status     TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  metrics    TEXT NOT NULL DEFAULT '{}',
  r2_key     TEXT,
  sha256     TEXT,
  width      INTEGER,
  height     INTEGER,
  error      TEXT,
  actor      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, route, viewport)
);
CREATE INDEX idx_demo_crawl_pages_week ON demo_crawl_pages (project_id, week, id DESC);

INSERT INTO project_demos (project_id, spec, updated_by, updated_at)
  SELECT 'pad-order', '{"base_url":"https://demo-pos.pms.id.vn","domain":"fnb_spa_pos","privacy":"mask_data","login":[{"goto":"/login"},{"keypad":"PDA_DEMO_OWNER_PIN"},{"click":"role=button[name=\"Confirm\"]","optional":true},{"click":"role=button[name=/later|not now|skip/i]","optional":true},{"wait_away":"/login"}],"post_allow":["/api/v1/auth/login","/hubs/order/negotiate"],"routes":[{"name":"board","path":"/spa"},{"name":"appointments","path":"/spa/appointments"},{"name":"my-day","path":"/spa/my-day"},{"name":"therapists","path":"/spa/therapists"},{"name":"roster","path":"/spa/roster"},{"name":"packages","path":"/spa/packages"},{"name":"services","path":"/spa/services"},{"name":"reports","path":"/spa/reports"},{"name":"open-bills","path":"/open-bills"},{"name":"shift-drawer","path":"/cash-declaration"},{"name":"settings","path":"/settings"}],"mask":[],"note":"Seeded demo tenant demo (spa template, synthetic data), owner test account by PIN. Never the Blue Bay site keys."}', 'migration:0137', '2026-11-27T00:00:00.000Z'
  WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'pad-order');
INSERT INTO project_demos (project_id, spec, updated_by, updated_at)
  SELECT 'sea-pms', '{"base_url":"https://demo.pms.id.vn","domain":"hotel_pms","privacy":"redact_text","login":[{"goto":"/login/"},{"fill":"input[autocomplete=\"username\"]","key":"ACME_DEMO_VIRTUAL_CLERK_LOGIN"},{"fill":"input[autocomplete=\"current-password\"]","key":"ACME_DEMO_VIRTUAL_CLERK_PASSWORD"},{"click":"button[type=\"submit\"]"},{"totp":"input[autocomplete=\"one-time-code\"]","key":"ACME_DEMO_VIRTUAL_CLERK_TOTP_SECRET"},{"click":"button[type=\"submit\"]"},{"wait_away":"/login"}],"post_allow":["/api/v1/auth"],"routes":[{"name":"dashboard","path":"/dashboard"},{"name":"reception","path":"/reception"},{"name":"reservations","path":"/reservations"},{"name":"housekeeping","path":"/housekeeping"},{"name":"free-rooms","path":"/free-rooms"},{"name":"arrivals","path":"/arrivals-on-date"},{"name":"back-office","path":"/back-office"},{"name":"gl-coa","path":"/back-office/gl/coa"},{"name":"cash-bank","path":"/back-office/cash-bank/balances"},{"name":"ar-ap-ageing","path":"/back-office/arap/ageing"}],"mask":[],"note":"Tenant acme-demo reads a copy of a hotel database: every text outside the UI chrome is redacted before the picture (privacy redact_text). Virtual clerk test account with TOTP."}', 'migration:0137', '2026-11-27T00:00:00.000Z'
  WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'sea-pms');
INSERT INTO project_demos (project_id, spec, updated_by, updated_at)
  SELECT 'acme-checkin', '{"base_url":"https://cdemo.pms.id.vn","domain":"online_checkin","privacy":"mask_data","login":[],"post_allow":[],"routes":[{"name":"guest-home","path":"/"},{"name":"kiosk","path":"/kiosk"},{"name":"search","path":"/search"},{"name":"privacy","path":"/privacy"}],"mask":[],"note":"Guest-facing pages only, no sign-in. The hotel admin (/Home) signs in with a PMS clerk of the demo hotel database, which holds hotel data, so it is not crawled."}', 'migration:0137', '2026-11-27T00:00:00.000Z'
  WHERE EXISTS (SELECT 1 FROM projects WHERE id = 'acme-checkin');
