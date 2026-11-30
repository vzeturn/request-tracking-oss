/**
 * The rubric the weekly loop scores the hub itself against (RT-0182, ADR 0031). Each dimension names the knowledge or
 * standard entries it is judged by; the model scores 0–5 with evidence from the platform snapshot and usage numbers.
 */

export const DIMENSION_GROUPS = ['ui', 'function', 'engineering', 'vision'] as const;
export type DimensionGroup = (typeof DIMENSION_GROUPS)[number];

export const GROUP_LABEL: Record<DimensionGroup, string> = {
  ui: 'Giao diện', function: 'Chức năng', engineering: 'Kỹ thuật', vision: 'Định hướng',
};

export interface Dimension { id: string; group: DimensionGroup; question: string; refs: string[] }

export const DIMENSIONS: Dimension[] = [
  { id: 'ui_visual', group: 'ui', question: 'Phân cấp thị giác, chữ, màu, hình ảnh có hiện đại, nhất quán và mang bản sắc riêng?', refs: ['visual-hierarchy', 'typography', 'imagery'] },
  { id: 'ui_system', group: 'ui', question: 'Có hệ token và thành phần dùng chung, không lệch kiểu giữa các màn hình?', refs: ['design-tokens', 'material-3'] },
  { id: 'ui_access', group: 'ui', question: 'Đạt WCAG 2.2 AA (tương phản, bàn phím, focus, vùng chạm, đọc màn hình)?', refs: ['color-contrast', 'wcag-22'] },
  { id: 'ui_mobile', group: 'ui', question: 'Dùng tốt trên điện thoại: bố cục, vùng chạm, tốc độ (Core Web Vitals)?', refs: ['core-web-vitals', 'apple-hig'] },
  { id: 'ui_feedback', group: 'ui', question: 'Trạng thái rỗng, đang tải, lỗi, thành công rõ ràng; có hoàn tác; chuyển động có chủ đích?', refs: ['nielsen-heuristics', 'motion'] },
  { id: 'fn_flow', group: 'function', question: 'Luồng gửi → duyệt → làm → bàn giao → nghiệm thu nhanh và ít phải hỏi lại?', refs: ['gov-service-patterns', 'kanban-flow'] },
  { id: 'fn_ai', group: 'function', question: 'AI làm trọn được bao nhiêu việc, giải thích quyết định và cho người sửa?', refs: ['human-ai-interaction', 'ai-engineering'] },
  { id: 'fn_insight', group: 'function', question: 'Đối tác và chủ dự án tự nắm được tiến độ, chi phí, rủi ro mà không cần hỏi?', refs: ['kanban-flow', 'dora'] },
  { id: 'fn_collab', group: 'function', question: 'Trao đổi, thông báo, nhắc việc đúng người, đúng lúc, không làm phiền?', refs: ['human-ai-interaction', 'nielsen-heuristics'] },
  { id: 'eng_quality', group: 'engineering', question: 'Kiến trúc sạch, tệp nhỏ, kiểm thử đủ, quyết định có ADR?', refs: ['clean-architecture', 'c4-adr', 'engineering-practice'] },
  { id: 'eng_security', group: 'engineering', question: 'Bảo mật và dữ liệu cá nhân đạt OWASP ASVS, luật Việt Nam mới nhất?', refs: ['owasp-asvs-5', 'secure-by-design', 'vn-pdpl-2025'] },
  { id: 'eng_reliability', group: 'engineering', question: 'Có mục tiêu sẵn sàng, nhật ký có cấu trúc, tự phát hiện và tự sửa lỗi?', refs: ['sre-slo', 'observability', 'workers-practices'] },
  { id: 'eng_cost', group: 'engineering', question: 'Chi phí hạ tầng và AI thấp so với giá trị mang lại?', refs: ['ai-engineering', 'twelve-factor'] },
  { id: 'vision_next', group: 'vision', question: 'So với công cụ quản lý yêu cầu tốt nhất hiện nay, điều gì sẽ giúp nền tảng đi trước một bước (AI chủ động, dự báo, giọng nói, tự phục vụ)?', refs: ['continuous-discovery', 'shape-up', 'double-diamond'] },
];

/** Rubric as prompt text: one line per dimension with its reference ids. */
export function rubricText(): string {
  return DIMENSION_GROUPS.map((group) => [
    `## ${GROUP_LABEL[group]}`,
    ...DIMENSIONS.filter((d) => d.group === group).map((d) => `- ${d.id}: ${d.question} (căn cứ: ${d.refs.join(', ')})`),
  ].join('\n')).join('\n\n');
}
