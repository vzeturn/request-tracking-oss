-- 0040 named repositories that no longer exist on GitHub; App.Auth was renamed. Those projects stay with the iMac.
UPDATE projects SET github = CASE id WHEN 'app-auth' THEN 'example-org/MultiFactor.NET' ELSE '' END
WHERE id IN ('mm-feed', 'mm-mfa', 'app-licensing-client', 'app-auth');
