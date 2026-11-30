-- The six MM and Acme projects billed through SR Cost Calculator; ids match its config/projects.json.
INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at) VALUES
  ('acme-checkin', 'Acme Check-In Online', 'acme', 'Check-in trực tuyến cho khách lưu trú', '~/Projects/SeaCheckin', 'acme-checkin', 1, 10, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('harbor-membership', 'Harbor App Membership', 'mm', 'Ứng dụng hội viên Harbor', '~/Projects/App-MEMBERSHIP', 'harbor-membership', 1, 20, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('sea-pms', 'SEA PMS', 'acme', 'Quản lý khách sạn: lễ tân, POS, kế toán, mua hàng', '~/Projects/SEA-PMS', 'sea-pms', 1, 30, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('pad-order', 'PDA Order', 'mm', 'Gọi món và spa trên thiết bị cầm tay', '~/Projects/LGC-PadOrder', 'pad-order', 1, 40, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('spa-membership', 'Bông Spa Membership', 'mm', 'Hội viên và đặt lịch Bông Spa', '~/Projects/SPA-MEMBERSHIP', 'spa-membership', 1, 50, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('acme-einvoice', 'Acme E-Invoice', 'acme', 'Cổng hóa đơn điện tử', '~/Projects/App-EINVOICE', 'acme-einvoice', 1, 60, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
