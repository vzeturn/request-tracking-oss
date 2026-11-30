-- RT-1246: GitHub repos were renamed to the acme-/sr- standard; keep projects.github in step.
UPDATE projects SET github = CASE id
  WHEN 'acme-checkin' THEN 'example-org/acme-checkinonline'
  WHEN 'harbor-membership' THEN 'example-org/acme-harbor-membership'
  WHEN 'sea-pms' THEN 'example-org/acme-pms'
  WHEN 'pad-order' THEN 'example-org/acme-pad-order'
  WHEN 'spa-membership' THEN 'example-org/acme-spa-membership'
  WHEN 'acme-einvoice' THEN 'example-org/acme-einvoice'
  WHEN 'acme-bfcheck' THEN 'example-org/acme-bfcheck'
  WHEN 'acme-inventory' THEN 'example-org/acme-inventory'
  WHEN 'acme-shiftwork' THEN 'example-org/acme-shiftwork'
  WHEN 'request-tracking' THEN 'example-org/request-tracking'
  WHEN 'site-backup' THEN 'example-org/site-backup'
  WHEN 'store-pos' THEN 'example-org/store-pos'
  WHEN 'channel-link-sync' THEN 'example-org/sr-channel-link-api'
  WHEN 'adms-attendance' THEN 'example-org/adms-collector'
  WHEN 'dev-library' THEN 'example-org/devlibrary'
  WHEN 'design-hub' THEN 'example-org/design-hub'
  WHEN 'sr-vigil' THEN 'example-org/sr-vigil'
  WHEN 'wifi-hub' THEN 'example-org/sr-wifi-hub'
  WHEN 'shared-core' THEN 'example-org/devlibrary-shared-core'
  ELSE github END
WHERE id IN ('acme-checkin','harbor-membership','sea-pms','pad-order','spa-membership','acme-einvoice','acme-bfcheck','acme-inventory','acme-shiftwork','request-tracking','site-backup','store-pos','channel-link-sync','adms-attendance','dev-library','design-hub','sr-vigil','wifi-hub','shared-core');
