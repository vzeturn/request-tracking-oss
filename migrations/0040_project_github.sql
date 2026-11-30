-- Standby dispatch (RT-0253, ADR 0045): when no watcher machine checks in, a Claude cloud routine asks the hub for the
-- next request and works it in the project's GitHub repository. A project without one stays with the iMac.
ALTER TABLE projects ADD COLUMN github TEXT NOT NULL DEFAULT '';

UPDATE projects SET github = CASE id
  WHEN 'acme-checkin' THEN 'example-org/SeaCheckin'
  WHEN 'harbor-membership' THEN 'example-org/App-MEMBERSHIP'
  WHEN 'sea-pms' THEN 'example-org/SEA-PMS'
  WHEN 'pad-order' THEN 'example-org/LGC-PadOrder'
  WHEN 'spa-membership' THEN 'example-org/SPA-MEMBERSHIP'
  WHEN 'acme-einvoice' THEN 'example-org/App-EINVOICE'
  WHEN 'acme-bfcheck' THEN 'example-org/App-BFCheck'
  WHEN 'acme-inventory' THEN 'example-org/App-Inventory'
  WHEN 'request-tracking' THEN 'example-org/RequestTracking'
  WHEN 'site-backup' THEN 'example-org/sitebackup'
  WHEN 'store-pos' THEN 'example-org/StorePos'
  WHEN 'channel-link-sync' THEN 'example-org/SEA-HLAPI'
  WHEN 'app-design-system' THEN 'example-org/App-DesignSystem'
  WHEN 'mm-feed' THEN 'example-org/App-Feed'
  WHEN 'app-auth' THEN 'example-org/App.Auth'
  WHEN 'mm-mfa' THEN 'example-org/App.Mfa'
  WHEN 'app-licensing-client' THEN 'example-org/App.Licensing.Client'
  WHEN 'ad-manager' THEN 'example-org/ad-manager'
  WHEN 'adms-attendance' THEN 'example-org/adms-attendance-collector'
  WHEN 'ops-dashboard' THEN 'example-org/ops-dashboard'
  WHEN 'claude-code-config' THEN 'example-org/claude-code-config'
  WHEN 'dev-library' THEN 'example-org/DevLibrary'
  ELSE '' END;
