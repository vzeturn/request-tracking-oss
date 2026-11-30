-- RT-0556 (owner 2026-11-21): the living roadmap lives in the hub. Stages hold items; an item links one or more
-- requests and its status is computed from them on read (never stored). Seeded from docs/ROADMAP.md (RT-0503);
-- the weekly self-improvement run appends items (origin 'ai') and opens the next stage when the last one runs low.
CREATE TABLE IF NOT EXISTS roadmap_stages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  seq        INTEGER NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  horizon    TEXT NOT NULL DEFAULT '',
  theme      TEXT NOT NULL DEFAULT '',
  gate       TEXT NOT NULL DEFAULT '',
  origin     TEXT NOT NULL DEFAULT 'seed' CHECK (origin IN ('seed', 'ai', 'owner')),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS roadmap_items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  stage_id    INTEGER NOT NULL REFERENCES roadmap_stages (id),
  seq         INTEGER NOT NULL,
  text        TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '[]',
  request_ids TEXT NOT NULL DEFAULT '[]',
  origin      TEXT NOT NULL DEFAULT 'seed' CHECK (origin IN ('seed', 'ai', 'owner')),
  evidence    TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_roadmap_items_stage ON roadmap_items (stage_id, seq);

INSERT INTO roadmap_stages (seq, name, horizon, theme, gate, origin, created_at) VALUES (0, 'Chặng 0', 'đã xong 21/11', 'Thông lượng, chặn rủi ro tức thời, nền 5★', '', 'seed', '2026-11-21T00:00:00.000Z');
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 0, 'Đợt 1 RT-0503: đóng khung dữ liệu không tin cậy, che kết quả công cụ, nút dừng khẩn, tài liệu quản trị AI; yêu cầu tạm dừng dài trả khoá tệp; tải k6 và diễn tập khôi phục', '["s:OWASP", "s:NIST Govern", "s:ISO 42001", "s:SRE"]', '[503]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 0;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 1, 'Giờ Việt Nam trên Discord; sự cố cao không ai nhận sau 45 phút bị báo ngay', '["s:DORA khôi phục", "f:chủ động"]', '[504]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 0;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 2, '100% không cần iMac: việc còn lại chuyển lên cloud và hub', '["f:độc lập"]', '[485]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 0;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 3, 'Nâng cấp 5★ đợt 0, 1, 2, 4: dòng thời gian, đo truy cập và tốc độ, cập nhật trực tiếp, idempotency, SLO, threat model', '["s:thang 100 D7, D10", "s:SRE"]', '[317, 318, 366, 367]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 0;
INSERT INTO roadmap_stages (seq, name, horizon, theme, gate, origin, created_at) VALUES (1, 'Chặng 1', '0–30 ngày', 'Gỡ trần, đo AI, có đường dự phòng', '', 'seed', '2026-11-21T00:00:00.000Z');
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 0, 'Giới hạn quyền phiên cloud theo kit dự án; xác nhận một chạm cho chính sách, kit, bàn giao', '["s:trần 79 → 86", "s:OWASP LLM06", "f:điều kiện L4"]', '[514]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 1;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 1, '', '["s:DORA", "s:FinOps", "f:giá trị"]', '[505]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 1;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 2, '', '["s:NIST Measure", "f:tự học", "f:chứng minh"]', '[506]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 1;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 3, '', '["s:OWASP LLM/Agentic"]', '[515]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 1;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 4, 'Nghiệm thu AI: chỉ chạy lại khi có bằng chứng mới; công cụ chỉ đọc không bị 429', '["s:DORA tỷ lệ lỗi", "s:FinOps"]', '[394, 395]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 1;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 5, '', '["s:DORA tỷ lệ lỗi", "f:tự học"]', '[507]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 1;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 6, '', '["s:ISO 42001", "f:độc lập"]', '[508]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 1;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 7, '', '["s:thang 100 D7, D10"]', '[516]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 1;
INSERT INTO roadmap_stages (seq, name, horizon, theme, gate, origin, created_at) VALUES (2, 'Chặng 2', '30–90 ngày · lên L4', 'Mục tiêu, bằng chứng, AI cùng làm, theo sự kiện', 'Mở khi RT-0505, RT-0506, RT-0514 xong', 'seed', '2026-11-21T00:00:00.000Z');
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 0, 'Biểu mẫu bàn giao có ô bằng chứng theo từng tiêu chí (5★ A1)', '["s:NIST Measure", "f:chứng minh"]', '[396]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 2;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 1, '', '["s:SLSA L2", "f:chứng minh"]', '[517]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 2;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 2, 'Đợt 3 5★: AI cùng làm trên màn hình (Hôm nay, trợ lý trong yêu cầu, tìm bằng lời)', '["s:thang 100 D7", "f:AI cùng làm"]', '[518]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 2;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 3, '', '["f:mục tiêu"]', '[520]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 2;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 4, '', '["s:DORA tỷ lệ lỗi < 10%", "f:tự học"]', '[521]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 2;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 5, 'Điều phối theo sự kiện (Queues + Durable Objects) và bộ quét xu hướng 7 ngày', '["s:DORA khôi phục < 1 giờ", "f:sự kiện", "f:dự báo"]', '[522]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 2;
INSERT INTO roadmap_stages (seq, name, horizon, theme, gate, origin, created_at) VALUES (3, 'Chặng 3', '3–12 tháng', 'Ra ngoài, thành hình mẫu', 'Mở khi thang 100 ≥ 86 và golden set ≥ 90% mỗi vai AI', 'seed', '2026-11-21T00:00:00.000Z');
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 0, 'Agent với agent cho đối tác', '["f:liên thông"]', '[523]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 3;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 1, 'Đo giá trị cho khách mỗi yêu cầu; báo cáo tuần tự viết', '["s:FinOps Run", "f:giá trị"]', '[524]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 3;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 2, 'Hồ sơ ISO 42001 sẵn đánh giá; hồ sơ minh bạch AI công khai', '["s:ISO 42001", "s:Luật AI 134/2025"]', '[525]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 3;
INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, created_at) SELECT id, 3, 'Công bố PLAYBOOK và bộ mẫu: thang L1–L5, golden set, gói bằng chứng', '["f:hình mẫu"]', '[526]', 'seed', '2026-11-21T00:00:00.000Z' FROM roadmap_stages WHERE seq = 3;
