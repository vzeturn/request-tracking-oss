// Exact definitions of the autonomy board (RT-0505). The same text is returned by the API / MCP tool, shown as the
// "Cách tính" hint on the page and repeated, with the SQL to reproduce a week, in docs/METRICS.md.

export const AUTONOMY_METRIC_IDS = ['mttr', 'rework', 'waiting', 'lead_time', 'ai_cost', 'self_accept'] as const;
export type AutonomyMetricId = (typeof AUTONOMY_METRIC_IDS)[number];

export interface AutonomyDefinition { id: AutonomyMetricId; label: string; how: string }

export const AUTONOMY_DEFINITIONS: AutonomyDefinition[] = [
  {
    id: 'mttr', label: 'MTTR sự cố (giờ)',
    how: 'Sự cố = yêu cầu loại bug có ưu tiên high/urgent hoặc mức nghiêm trọng critical/blocker. Tính cho sự cố có lần bàn giao ĐẦU TIÊN (sự kiện action:deliver) rơi trong tuần: giờ từ lúc tạo đến lần bàn giao đó. Hiển thị trung bình và trung vị.',
  },
  {
    id: 'rework', label: 'Mở lại / gửi trả',
    how: 'Mẫu số = yêu cầu có LẦN CHUYỂN SANG HOÀN TẤT CUỐI (sự kiện action:accept, hoặc lần bàn giao ghi "→ Hoàn tất") nằm trong tuần và là hành động đổi trạng thái cuối cùng của yêu cầu. Tử số = trong số đó, yêu cầu từng có sự kiện action:reopen (sau một sự kiện bàn giao) trước lúc nghiệm thu. Kèm số yêu cầu bị chính AI nghiệm thu gửi trả (actor "Trợ lý AI (nghiệm thu)").',
  },
  {
    id: 'waiting', label: 'Thời gian chờ (giờ)',
    how: 'Mỗi sự kiện waiting mở một khoảng chờ theo bên (chủ dự án, bên yêu cầu, AI hub, đã đặt lịch) cho đến sự kiện resumed/answered/action:* kế tiếp (hoặc hiện tại). Cộng phần khoảng chờ nằm trong tuần theo từng bên: tổng giờ, số khoảng, trung bình = tổng / số khoảng.',
  },
  {
    id: 'lead_time', label: 'Lead time (giờ)',
    how: 'Giờ từ lúc tạo đến lần chuyển sang nghiệm thu cuối, cho yêu cầu được nghiệm thu trong tuần. Hiển thị trung vị và p90 (hạng gần nhất: phần tử thứ ceil(0,9·n) sau khi sắp xếp).',
  },
  {
    id: 'ai_cost', label: 'Chi phí AI / yêu cầu xong',
    how: 'Tổng amount_vnd của work_logs loại ai có created_at trong tuần (theo dự án) chia cho số yêu cầu được nghiệm thu trong tuần. Dòng "Toàn hệ" kèm thêm chi phí gọi AI của hub (bảng ai_usage, USD, không theo dự án) chia cho cùng số yêu cầu xong.',
  },
  {
    id: 'self_accept', label: 'AI tự nghiệm thu',
    how: 'Mẫu số = số lần bàn giao (action:deliver) trong tuần, gồm cả yêu cầu chỉ có delivered_at mà không có sự kiện bàn giao. Tử số = bàn giao không qua người: (a) direct_complete: chính lần bàn giao chuyển yêu cầu sang Hoàn tất ("… → Hoàn tất (đã tự kiểm tra)"); (b) ai_acceptor: lần nghiệm thu kế tiếp (action:accept trước lần bàn giao sau) do "Trợ lý AI (nghiệm thu)" thực hiện. Bàn giao chưa được nghiệm thu, hoặc nghiệm thu bởi người, chỉ nằm ở mẫu số.',
  },
];
