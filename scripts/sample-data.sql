-- Sample data for a local database (pnpm setup:local). Every name here is made up; running it twice changes nothing.
INSERT OR IGNORE INTO orgs (id, name, discord_channel_id, created_at)
  VALUES ('demo', 'Demo Partner', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
  VALUES ('demo-app', 'Demo App', 'demo', 'A made-up project to try the request flow on.', NULL, NULL, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
INSERT INTO requests (project_id, type, title, priority, description, status, requester_email, requester_name, created_at, updated_at)
  SELECT 'demo-app', 'feature', 'Sample request: export the order list as CSV', 'normal',
    'A made-up request so the list is not empty. Approve it, add tasks, deliver it: nothing leaves this machine.',
    'submitted', 'partner@example.com', 'Sample Partner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE NOT EXISTS (SELECT 1 FROM requests WHERE project_id = 'demo-app');
