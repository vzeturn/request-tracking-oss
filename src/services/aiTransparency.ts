import type { Env } from '../env';
import type { AiAudit, Control } from './aiAudit';

/**
 * Public AI transparency page (RT-0525): Luật Trí tuệ nhân tạo 134/2025 and ISO/IEC 42001 A.8 information for
 * interested parties. Standalone HTML, no scripts, fonts or images; palette copied from web/src/tokens.css.
 */

export const TRANSPARENCY_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const STYLE = `
:root{--bg:#f3f0fa;--surface:#ffffff;--text:#17142e;--muted:#575073;--accent:#a8380f;--border:#dad5ea;--ok:#1c6e52;--bad:#a8243a;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#0d0b1f;--surface:#1f1d30;--text:#f6f3ff;--muted:#a9a2cc;--accent:#ffc46b;--border:#343243;--ok:#6ce3bd;--bad:#ff8f9c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 system-ui,'Segoe UI',Roboto,sans-serif;overflow-wrap:anywhere}
main{max-width:760px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:1.75rem;line-height:1.25;margin:0 0 8px;color:var(--accent)}
h2{font-size:1.2rem;margin:32px 0 8px}
p{margin:8px 0}.muted{color:var(--muted)}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;background:var(--surface);font-size:.95rem}
th,td{border:1px solid var(--border);padding:8px;text-align:left;vertical-align:top}
th{color:var(--muted);font-weight:600}
.pass{color:var(--ok);font-weight:600}.fail{color:var(--bad);font-weight:600}
footer{margin-top:40px;color:var(--muted);font-size:.875rem}
`;

const ROLES: Array<[string, string, string]> = [
  ['Sơ duyệt và tự duyệt yêu cầu', 'Claude Sonnet / Haiku', 'Phân loại, ưu tiên, duyệt trong chính sách tự duyệt của chủ dự án'],
  ['Phiên làm việc trên cloud', 'Claude Code', 'Viết mã, review độc lập, merge, deploy'],
  ['Nghiệm thu AI', 'Claude Haiku → Sonnet', 'Đóng hoặc trả lại bàn giao'],
  ['Trợ lý vận hành', 'Claude Sonnet', 'Thao tác dữ liệu dự án qua công cụ được phép'],
  ['Tự cải tiến', 'Claude Sonnet', 'Chỉ đề xuất, chủ dự án quyết'],
  ['Chuyển giọng nói thành chữ khi tạo yêu cầu bằng giọng nói', 'Whisper large-v3-turbo trên Cloudflare Workers AI', 'Chỉ chép lời, không quyết định gì'],
];

const STATUS: Record<Control['status'], [string, string]> = { pass: ['Đạt', 'pass'], fail: ['Chưa đạt', 'fail'], na: ['Không áp dụng', ''] };

export const vnTime = (iso: string): string => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const d = new Date(ms + 7 * 3_600_000).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 16)} (giờ Việt Nam)`;
};

function auditSection(audit: AiAudit | null, unreadable: boolean): string {
  const head = '<h2>Đánh giá nội bộ hằng tháng</h2>';
  if (unreadable) return `${head}<p>Chưa đọc được kết quả đánh giá lúc này.</p>`;
  if (!audit) return `${head}<p>Chưa có lượt đánh giá nào; lượt đầu chạy ngày 1 tháng tới.</p>`;
  const applicable = audit.passed + audit.failed;
  const rows = audit.controls.map((c) => {
    const [label, cls] = STATUS[c.status];
    return `<tr><td>${escapeHtml(c.id)}</td><td>${escapeHtml(c.title)}</td><td class="${cls}">${label}</td></tr>`;
  }).join('');
  return `${head}<p>Tháng ${escapeHtml(audit.month)}: ${audit.passed}/${applicable} kiểm soát đạt. Chạy lúc ${escapeHtml(vnTime(audit.ran_at))}.</p>
<div class="scroll"><table><thead><tr><th>Mã</th><th>Kiểm soát</th><th>Kết quả</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function renderTransparencyPage(env: Env, audit: AiAudit | null, opts: { unreadable?: boolean; now?: number } = {}): string {
  const roles = ROLES.map(([role, model, decides]) =>
    `<tr><td>${escapeHtml(role)}</td><td>${escapeHtml(model)}</td><td>${escapeHtml(decides)}</td><td>Chủ dự án</td></tr>`).join('');
  const contact = env.EMAIL_FROM ? escapeHtml(env.EMAIL_FROM) : 'chủ dự án';
  const generated = vnTime(new Date(opts.now ?? Date.now()).toISOString());
  return `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Minh bạch AI · Request Tracking</title><meta name="robots" content="index,follow"><style>${STYLE}</style></head>
<body><main>
<h1>Minh bạch AI · Request Tracking</h1>
<p>Hub này dùng AI để tiếp nhận, làm và kiểm tra yêu cầu phần mềm. Trang này nói AI làm gì, dùng dữ liệu gì, giới hạn ở đâu và cách khiếu nại.</p>
<h2>Phân loại rủi ro</h2>
<p>Tự đánh giá theo Luật Trí tuệ nhân tạo 134/2025/QH15: rủi ro thấp. AI hỗ trợ công việc phát triển phần mềm nội bộ, không ra quyết định về con người (tuyển dụng, tín dụng, y tế, sinh trắc). Mọi quyết định có người chịu trách nhiệm giám sát.</p>
<p class="muted">Đánh giá tác động: docs/AI_IMPACT_ASSESSMENT.md</p>
<h2>AI làm gì</h2>
<div class="scroll"><table><thead><tr><th>Vai</th><th>Model</th><th>Quyết định được gì</th><th>Người giám sát</th></tr></thead><tbody>${roles}</tbody></table></div>
<h2>Dữ liệu AI dùng</h2>
<p>Nội dung yêu cầu, bình luận, tệp đính kèm do người dùng gửi; mã và tài liệu trong kho mã của dự án; kết quả công cụ vận hành (đã che bí mật). Không cố ý đưa dữ liệu cá nhân của khách hàng cuối vào AI; khoá bí mật không bao giờ đi vào prompt.</p>
<p>Nhà cung cấp mô hình: Anthropic (Claude) và Cloudflare Workers AI (Whisper); hạ tầng: Cloudflare. Dữ liệu do người khác viết được xử lý như dữ liệu, không phải chỉ thị.</p>
<h2>Giới hạn</h2>
<p>AI không tự quyết chi tiền mới, việc pháp lý/hợp đồng, thao tác không đảo ngược trên dữ liệu khách khi chưa có sao lưu đã kiểm. AI có thể sai: mỗi bàn giao có bằng chứng theo tiêu chí, review độc lập và gói bằng chứng ký số kiểm được tại /evidence. Chủ dự án có nút dừng khẩn tắt mọi việc AI tự làm.</p>
<h2>Nhận biết nội dung do AI tạo</h2>
<p>Bình luận, bàn giao và tin nhắn do AI viết ghi tác giả bắt đầu bằng "AI" hoặc "Trợ lý AI" trên dòng thời gian của yêu cầu.</p>
<h2>Khiếu nại và xem lại</h2>
<p>Mở lại yêu cầu kèm lý do (yêu cầu quay về để chủ dự án xem lại), hoặc viết thư tới ${contact}. Việc xem lại do chủ dự án quyết, không phải AI đã ra quyết định. Phản hồi trong 5 ngày làm việc.</p>
${auditSection(audit, opts.unreadable === true)}
<footer>Cập nhật theo mã nguồn; RT-0525. Tạo lúc ${escapeHtml(generated)}.</footer>
</main></body></html>`;
}
