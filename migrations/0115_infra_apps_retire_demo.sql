-- RT-1063: the Fly apps sea-pms-demo and sea-pms-demo-sql were destroyed on 2026-11-24 (RT-0877); the PMS demo is
-- now the acme-demo tenant on acme-pms-cloudtest. Fly's logs API answers 401 for a missing app, so the log sweep kept
-- reporting a refused token. The sweep now retires such rows itself (Machines API 404); this removes the two known ones.
DELETE FROM infra_apps WHERE app IN ('sea-pms-demo', 'sea-pms-demo-sql') AND fly_org = 'app-151';
