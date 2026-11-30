/**
 * Design knowledge the hub's AI uses to judge its own platform and to set direction (RT-0182, ADR 0031): graphic and
 * visual design, product and UX design, software design, project and product management. Each entry names its source
 * and when it was last checked against it; the weekly self-improvement loop lists entries due for a refresh, and a
 * coding session re-reads the source and updates the entry. An empty `verified_at` means "not checked yet". Area "industry"
 * holds the leading products of each demo domain (RT-1407, src/platform/industryBenchmarks.ts).
 */
import type { Domain } from '../services/demoCrawl';
import { INDUSTRY_BENCHMARKS } from './industryBenchmarks';

export const KNOWLEDGE_AREAS = ['graphic', 'ux', 'software', 'project', 'industry'] as const;
export type KnowledgeArea = (typeof KNOWLEDGE_AREAS)[number];

export const AREA_LABEL: Record<KnowledgeArea, string> = {
  graphic: 'Thiết kế đồ họa, hình ảnh',
  ux: 'Thiết kế sản phẩm, trải nghiệm',
  software: 'Thiết kế phần mềm',
  project: 'Thiết kế, quản lý dự án',
  industry: 'Chuẩn ngành: sản phẩm dẫn đầu theo lĩnh vực',
};

export interface Knowledge {
  id: string;
  area: KnowledgeArea;
  title: string;
  source: string;
  /** What to apply, in plain Vietnamese: short enough to sit in a weekly prompt. */
  principles: string;
  verified_at: string;
  review_days: number;
  /** Industry entries: the demo domain and the checklist features (industryChecklist.ts) the product offers. */
  domain?: Domain;
  features?: string[];
}

export const DESIGN_KNOWLEDGE: Knowledge[] = [
  // Graphic and visual design
  { id: 'visual-hierarchy', area: 'graphic', title: 'Nguyên tắc thiết kế thị giác (NN/g)', source: 'https://www.nngroup.com/articles/principles-visual-design/',
    principles: 'Phân cấp rõ (kích thước, độ đậm, màu, khoảng trắng); một điểm nhấn chính mỗi màn hình; nhóm theo Gestalt (gần nhau, tương đồng); cân bằng và tỉ lệ nhất quán.',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'typography', area: 'graphic', title: 'Chữ và khả năng đọc', source: 'https://practicaltypography.com/',
    principles: 'Dòng 45–90 ký tự, giãn dòng 1,4–1,6; tối đa 2 họ chữ; thang cỡ chữ cố định; tiếng Việt cần phông đủ dấu và không vỡ dấu khi in đậm.',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'color-contrast', area: 'graphic', title: 'Màu và tương phản (WCAG 2.2, APCA dự thảo WCAG 3)', source: 'https://www.w3.org/TR/WCAG22/',
    principles: 'Tương phản chữ ≥ 4.5:1, thành phần giao diện ≥ 3:1; không truyền thông tin chỉ bằng màu; bảng màu sáng/tối đều đạt; theo dõi APCA cho thế hệ chuẩn sau.',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'design-tokens', area: 'graphic', title: 'Design token theo định dạng W3C DTCG (bản ổn định 2025.10)', source: 'https://www.designtokens.org/',
    principles: 'Màu, chữ, khoảng cách, bo góc, bóng, chuyển động là token có tên theo vai trò (không theo giá trị); một nguồn token dùng chung cho web, ứng dụng và tài liệu.',
    verified_at: '2026-11-21', review_days: 365 },
  { id: 'material-3', area: 'graphic', title: 'Material Design 3 (Expressive)', source: 'https://m3.material.io/',
    principles: 'Hệ màu theo vai trò, chuyển động có ý nghĩa, thành phần thích ứng theo kích thước màn hình, trạng thái tương tác rõ (hover, focus, pressed).',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'apple-hig', area: 'graphic', title: 'Apple Human Interface Guidelines', source: 'https://developer.apple.com/design/human-interface-guidelines',
    principles: 'Rõ ràng, tôn trọng nội dung, chiều sâu; vùng chạm ≥ 44 pt; hỗ trợ Dynamic Type, chế độ tối, giảm chuyển động.',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'imagery', area: 'graphic', title: 'Hình ảnh trên web (web.dev)', source: 'https://web.dev/learn/images',
    principles: 'Ảnh đáp ứng (srcset), định dạng AVIF/WebP, đặt kích thước để không xô lệch bố cục, tải lười ngoài màn hình; ảnh có chữ thay thế; minh họa cùng phong cách thương hiệu.',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'motion', area: 'graphic', title: 'Chuyển động có chủ đích', source: 'https://m3.material.io/styles/motion/overview',
    principles: 'Chuyển động giải thích thay đổi trạng thái, 150–300 ms cho thao tác thường; tôn trọng prefers-reduced-motion; không chặn thao tác.',
    verified_at: '2026-11-18', review_days: 365 },

  // Product and UX design
  { id: 'nielsen-heuristics', area: 'ux', title: '10 nguyên tắc khả dụng của Nielsen', source: 'https://www.nngroup.com/articles/ten-usability-heuristics/',
    principles: 'Cho thấy trạng thái hệ thống; ngôn ngữ người dùng; cho phép hoàn tác; nhất quán; phòng lỗi; nhận ra hơn nhớ lại; tối giản; thông báo lỗi giúp khắc phục; trợ giúp đúng chỗ.',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'iso-9241-210', area: 'ux', title: 'ISO 9241-210 thiết kế lấy con người làm trung tâm', source: 'https://www.iso.org/standard/77520.html',
    principles: 'Hiểu bối cảnh sử dụng, xác định yêu cầu người dùng, thiết kế, đánh giá với người dùng thật, lặp lại.',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'laws-of-ux', area: 'ux', title: 'Laws of UX (Fitts, Hick, Jakob, Doherty…)', source: 'https://lawsofux.com/',
    principles: 'Mục tiêu bấm lớn và gần (Fitts); bớt lựa chọn cùng lúc (Hick); giống thói quen ứng dụng quen thuộc (Jakob); phản hồi dưới 400 ms (Doherty).',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'core-web-vitals', area: 'ux', title: 'Core Web Vitals', source: 'https://web.dev/articles/vitals',
    principles: 'LCP ≤ 2,5 s, INP ≤ 200 ms, CLS ≤ 0,1 ở phân vị 75 trên điện thoại.',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'gov-service-patterns', area: 'ux', title: 'Mẫu biểu mẫu và dịch vụ (GOV.UK Design System)', source: 'https://design-system.service.gov.uk/patterns/',
    principles: 'Một việc mỗi trang khi biểu mẫu dài; câu hỏi bằng lời thường; báo lỗi ngay cạnh ô và tóm tắt đầu trang; cho kiểm tra lại trước khi gửi; xác nhận rõ sau khi gửi.',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'human-ai-interaction', area: 'ux', title: 'Hướng dẫn tương tác người–AI (Microsoft HAX, Google PAIR)', source: 'https://www.microsoft.com/en-us/haxtoolkit/ai-guidelines/',
    principles: 'Nói rõ AI làm được gì và chắc đến đâu; giải thích vì sao AI quyết định; cho người sửa, bỏ qua, hoàn tác quyết định của AI; học từ phản hồi; không làm phiền sai lúc.',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'continuous-discovery', area: 'ux', title: 'Khám phá liên tục và Jobs-to-be-Done', source: 'https://www.producttalk.org/',
    principles: 'Gắn mỗi tính năng với việc người dùng cần hoàn thành và một kết quả đo được; thử nghiệm nhỏ trước khi làm lớn.',
    verified_at: '2026-11-21', review_days: 730 },

  // Software design
  { id: 'clean-architecture', area: 'software', title: 'Clean/Hexagonal Architecture, DDD', source: 'https://alistair.cockburn.us/hexagonal-architecture/',
    principles: 'Nghiệp vụ không phụ thuộc hạ tầng; cổng/bộ chuyển đổi; ranh giới theo miền; mỗi tệp một trách nhiệm (≤ 400 dòng).',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'twelve-factor', area: 'software', title: 'The Twelve-Factor App', source: 'https://12factor.net/',
    principles: 'Cấu hình qua môi trường, tiến trình không trạng thái, nhật ký là luồng sự kiện, môi trường phát triển gần giống thật.',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'c4-adr', area: 'software', title: 'Mô hình C4 và Architecture Decision Records', source: 'https://c4model.com/',
    principles: 'Sơ đồ ngữ cảnh → khối chứa → thành phần; mỗi quyết định kiến trúc ghi một ADR (bối cảnh, quyết định, hệ quả).',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'dora', area: 'software', title: 'Chỉ số DORA', source: 'https://dora.dev/guides/dora-metrics/',
    principles: 'Theo dõi tần suất triển khai, thời gian từ thay đổi đến chạy thật, tỷ lệ thay đổi lỗi, thời gian khôi phục và tỷ lệ làm lại (năm chỉ số theo hướng dẫn DORA cập nhật 01/2026).',
    verified_at: '2026-11-21', review_days: 365 },
  { id: 'sre-slo', area: 'software', title: 'SRE: SLO và ngân sách lỗi', source: 'https://sre.google/sre-book/service-level-objectives/',
    principles: 'Đặt mục tiêu sẵn sàng và độ trễ theo trải nghiệm người dùng; cảnh báo theo tốc độ tiêu ngân sách lỗi; tự sửa trước khi người phải vào.',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'observability', area: 'software', title: 'Quan sát hệ thống (OpenTelemetry)', source: 'https://opentelemetry.io/docs/concepts/',
    principles: 'Nhật ký có cấu trúc, chỉ số, vết theo yêu cầu; mã định danh xuyên suốt; không ghi bí mật hay dữ liệu cá nhân vào nhật ký.',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'secure-by-design', area: 'software', title: 'Secure by Design (CISA) và RFC 9457', source: 'https://www.cisa.gov/securebydesign',
    principles: 'An toàn mặc định, không mật khẩu mặc định, nhận trách nhiệm về kết quả bảo mật; lỗi API trả dạng problem+json (RFC 9457).',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'workers-practices', area: 'software', title: 'Thực hành tốt Cloudflare Workers', source: 'https://developers.cloudflare.com/workers/best-practices/',
    principles: 'Không giữ trạng thái toàn cục giữa yêu cầu; dùng waitUntil cho việc nền; giới hạn CPU; truy vấn D1 có chỉ mục và theo lô.',
    verified_at: '2026-11-18', review_days: 365 },
  { id: 'ai-engineering', area: 'software', title: 'Kỹ thuật hệ thống dùng AI', source: 'https://docs.claude.com/en/docs/build-with-claude/prompt-engineering/overview',
    principles: 'Đầu ra có lược đồ; bộ đánh giá trước khi đổi câu lệnh hay mô hình; bộ nhớ đệm câu lệnh; trần chi phí; người duyệt bước rủi ro; ghi lại lý do quyết định.',
    verified_at: '2026-11-18', review_days: 365 },

  // Project and product management
  { id: 'shape-up', area: 'project', title: 'Shape Up (Basecamp)', source: 'https://basecamp.com/shapeup',
    principles: 'Định hình việc trước khi làm (vấn đề, giới hạn công sức, rủi ro); chu kỳ ngắn có cam kết; cắt phạm vi chứ không kéo dài thời hạn.',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'kanban-flow', area: 'project', title: 'Kanban và chỉ số dòng chảy', source: 'https://kanbanguides.org/',
    principles: 'Giới hạn việc đang làm; đo thời gian chu trình, thông lượng, tuổi của việc; chỉ ra chỗ tắc nghẽn để gỡ.',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'scrum-guide', area: 'project', title: 'Scrum Guide 2020', source: 'https://scrumguides.org/',
    principles: 'Mục tiêu sản phẩm, mục tiêu mỗi vòng, định nghĩa hoàn thành; minh bạch, kiểm tra, thích ứng.',
    verified_at: '2026-11-18', review_days: 730 },
  { id: 'pmbok', area: 'project', title: 'PMBOK Guide (PMI), bản thứ 8 (11/2025)', source: 'https://www.pmi.org/standards/pmbok',
    principles: 'Bản thứ 8 gồm 6 nguyên tắc và 7 lĩnh vực hiệu quả (performance domain), hướng dẫn quy trình ở dạng Focus Areas; quản lý theo giá trị, bên liên quan, rủi ro, chất lượng, thích ứng (bản này mở rộng thêm phần AI và mua sắm).',
    verified_at: '2026-11-21', review_days: 365 },
  { id: 'double-diamond', area: 'project', title: 'Double Diamond (Design Council)', source: 'https://www.designcouncil.org.uk/our-resources/the-double-diamond/',
    principles: 'Khám phá → xác định vấn đề → phát triển phương án → bàn giao; mở rộng rồi thu hẹp ở mỗi giai đoạn.',
    verified_at: '2026-11-18', review_days: 730 },

  // Industry leaders per demo domain
  ...INDUSTRY_BENCHMARKS,
];

const DAY_MS = 86_400_000;

export interface StaleKnowledge { id: string; title: string; source: string; reason: string }

/**
 * Entries never checked against their source, or past their review date. industryReviewDays (setting
 * demo_growth.benchmark_review_days) replaces the review period of the industry entries.
 */
export function staleKnowledge(now: Date = new Date(), opts: { industryReviewDays?: number } = {}): StaleKnowledge[] {
  const out: StaleKnowledge[] = [];
  for (const k of DESIGN_KNOWLEDGE) {
    if (!k.verified_at) { out.push({ id: k.id, title: k.title, source: k.source, reason: 'chưa đối chiếu nguồn' }); continue; }
    const days = k.area === 'industry' && opts.industryReviewDays ? opts.industryReviewDays : k.review_days;
    const due = Date.parse(k.verified_at) + days * DAY_MS;
    if (due <= now.getTime()) out.push({ id: k.id, title: k.title, source: k.source, reason: `quá hạn rà soát từ ${new Date(due).toISOString().slice(0, 10)}` });
  }
  return out;
}

/** Plain text of the catalogue, grouped by area, for prompts and the MCP tool. */
export function knowledgeDigest(): string {
  return KNOWLEDGE_AREAS.map((area) => [
    `## ${AREA_LABEL[area]}`,
    ...DESIGN_KNOWLEDGE.filter((k) => k.area === area).map((k) => `- [${k.id}]${k.domain ? ` (${k.domain})` : ''} ${k.title}: ${k.principles}`),
  ].join('\n')).join('\n\n');
}
