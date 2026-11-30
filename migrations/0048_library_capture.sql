-- RT-0228 (ADR 0053): a test account that is an organisation admin, so the inspection console can take read-only shots
-- of the project library (/library) as an organisation admin sees it. Signs in only through capture sessions
-- (test_account = 1); its organisation comes from the session's scope_org. scope_pages = 2 marks a library shot session.
INSERT OR IGNORE INTO users (email, name, org, role, active, created_at, test_account, org_admin) VALUES
  ('ai-shot-orgadmin@test.rt.hubsite.example', 'Tài khoản thử: quản trị tổ chức (AI, chỉ xem)', 'sr', 'partner', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1, 1);
