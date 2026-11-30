-- RT-0193 part 2 (ADR 0037): page screenshots per role, taken by the hub itself with dedicated test accounts.
-- A capture session is scoped to one request (scope_request_id) and the request's organisation (scope_org), read only,
-- a few minutes long, and revoked right after the shot; test accounts can sign in no other way.
ALTER TABLE sessions ADD COLUMN scope_request_id INTEGER;
ALTER TABLE sessions ADD COLUMN scope_org TEXT;
ALTER TABLE users ADD COLUMN test_account INTEGER NOT NULL DEFAULT 0;

INSERT OR IGNORE INTO users (email, name, org, role, active, created_at, test_account) VALUES
  ('ai-shot-partner@test.rt.hubsite.example', 'Tài khoản thử: đối tác (AI, chỉ xem)', 'sr', 'partner', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1),
  ('ai-shot-owner@test.rt.hubsite.example', 'Tài khoản thử: chủ dự án (AI, chỉ xem)', 'sr', 'owner', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1);
