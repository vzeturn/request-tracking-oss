-- Every project is presented under the Acme brand; ids and repository paths stay as they are.
UPDATE projects SET name = 'Acme Membership', org = 'acme' WHERE id = 'harbor-membership';
UPDATE projects SET name = 'Acme PMS', org = 'acme' WHERE id = 'sea-pms';
UPDATE projects SET name = 'Acme PDA Order', org = 'acme' WHERE id = 'pad-order';
UPDATE projects SET name = 'Acme Spa Membership', org = 'acme' WHERE id = 'spa-membership';

INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at) VALUES
  ('acme-bfcheck', 'Acme BFCheck', 'acme', 'Quẹt thẻ phòng để kiểm tra quyền ăn sáng và dịch vụ', '~/Projects/App-BFCheck', 'acme-bfcheck', 1, 70, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('acme-inventory', 'Acme Inventory', 'acme', 'Kiểm kê kho nhà hàng theo kỳ', '~/Projects/App-Inventory', 'acme-inventory', 1, 80, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
