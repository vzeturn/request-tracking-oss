-- SR's own projects (ADR 0014): tracked here for the owner and the agent, never shown to or billed to Acme.
INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at) VALUES
  ('request-tracking', 'Request Tracking', 'sr', 'Hệ thống tiếp nhận và theo dõi yêu cầu (rt.hubsite.example)', '~/Projects/RequestTracking', NULL, 1, 100, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('sr-cost-calculator', 'SR Cost Calculator', 'sr', 'Tính chi phí và lập đề nghị thanh toán hằng tháng', '~/Projects/SR Cost Calculator', NULL, 1, 101, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('site-backup', 'sitebackup', 'sr', 'Quản lý sao lưu SQL Server qua agent Go', '~/Projects/sitebackup', NULL, 1, 102, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('store-pos', 'StorePos', 'sr', 'Phần mềm bán hàng StorePos', '~/Projects/StorePos', NULL, 1, 103, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('channel-link-sync', 'Channel Link Sync', 'sr', 'Đồng bộ PMS với Channel Link (hub và agent Go)', '~/Projects/SEA-HLAPI', NULL, 1, 104, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('app-design-system', 'MM Design System', 'sr', 'Bộ tiêu chuẩn chất lượng và thiết kế dùng chung', '~/Projects/App-DesignSystem', NULL, 1, 105, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('mm-feed', 'MM Feed', 'sr', 'MM Feed', '~/Projects/App-Feed', NULL, 1, 106, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('app-auth', 'App.Auth', 'sr', 'Thư viện xác thực nhiều lớp cho .NET', '~/Projects/App.Auth', NULL, 1, 107, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('mm-mfa', 'App.Mfa', 'sr', 'Thư viện TOTP hai lớp cho ứng dụng .NET', '~/Projects/App.Mfa', NULL, 1, 108, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('app-licensing-client', 'App.Licensing.Client', 'sr', 'Thư viện kiểm tra bản quyền phía máy khách', '~/Projects/App.Licensing.Client', NULL, 1, 109, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('ad-manager', 'AD Manager', 'sr', 'Quản trị Active Directory doanh nghiệp', '~/Projects/ad-manager', NULL, 1, 110, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('adms-attendance', 'ADMS Attendance Collector', 'sr', 'Nhận dữ liệu chấm công từ máy ZKTeco (ADMS/PUSH)', '~/Projects/adms-attendance-collector', NULL, 1, 111, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('ops-dashboard', 'Ops Dashboard', 'sr', 'Bảng theo dõi vận hành hạ tầng AWS', '~/Projects/ops-dashboard', NULL, 1, 112, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('claude-code-config', 'Claude Code Config', 'sr', 'Cấu hình Claude Code dùng chung cho các máy', '~/Projects/claude-code-config', NULL, 1, 113, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
