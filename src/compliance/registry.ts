import { STANDARDS, TOPICS, type Standard, type Topic } from './standards';

/** Helpers over the standards registry (ADR 0030): prompt digests, topic detection and staleness. */

const DAY = 86_400_000;

/** Words that put a request on a topic; Vietnamese with and without diacritics, plus English. */
const KEYWORDS: Record<Topic, RegExp> = {
  personal_data: /dữ liệu cá nhân|du lieu ca nhan|thông tin khách|khách hàng|hội viên|thành viên|cccd|căn cước|hộ chiếu|passport|số điện thoại|email|e-mail|ngày sinh|địa chỉ|personal data|privacy|gdpr|đồng ý|consent|xuất danh sách|export/i,
  security: /bảo mật|an ninh|mật khẩu|password|đăng nhập|login|xác thực|otp|2fa|mfa|phân quyền|quyền|token|khoá|api key|mã hoá|encrypt|lỗ hổng|tấn công|security|auth/i,
  payment: /thanh toán|payment|thẻ|card|vietqr|chuyển khoản|hoàn tiền|refund|công nợ|đặt cọc|cọc|tiền|giá|price|ví điện tử/i,
  invoice: /hoá đơn|hóa đơn|invoice|e-invoice|thuế|vat|tax|chứng từ|biên lai|misa|vnpt/i,
  ui: /giao diện|màn hình|nút|trang|biểu mẫu|form|bố cục|layout|màu|font|hiển thị|thiết kế|design|ui|ux|responsive|điện thoại/i,
  image: /hình|ảnh|image|photo|logo|icon|biểu tượng|banner|video/i,
  ai: /\bai\b|trí tuệ nhân tạo|chatbot|gpt|claude|tự động trả lời|tạo nội dung|machine learning|nhận diện/i,
  ecommerce: /đặt hàng|đặt phòng|booking|đặt lịch|bán hàng|giỏ hàng|khuyến mãi|voucher|quảng cáo|marketing|website|online/i,
  accommodation: /lưu trú|tạm trú|khai báo|check-?in|nhận phòng|khách sạn|hotel|khách nước ngoài|pms|buồng phòng/i,
  mobile_app: /app|ứng dụng|android|ios|play store|app store|testflight|di động|mobile/i,
  engineering: /triển khai|deploy|phát hành|cập nhật|backup|sao lưu|thư viện|dependency|máy chủ|server|cơ sở dữ liệu|database|tích hợp|api/i,
};

/** Topics a piece of text touches, in registry order. */
export function topicsOf(text: string): Topic[] {
  return TOPICS.filter((topic) => KEYWORDS[topic].test(text));
}

export function findStandard(id: string): Standard | undefined {
  return STANDARDS.find((s) => s.id === id);
}

/** Entries to apply now: in force or upcoming (a proposal or a superseded text is never applied). */
export function applicable(topics?: readonly Topic[]): Standard[] {
  return STANDARDS.filter((s) => (s.status === 'in_force' || s.status === 'upcoming')
    && (!topics || topics.length === 0 || s.topics.some((t) => topics.includes(t))));
}

function line(s: Standard): string {
  const when = s.effective ? (s.status === 'upcoming' ? `, áp dụng từ ${s.effective}` : `, hiệu lực ${s.effective}`) : '';
  return `- [${s.id}] ${s.title} (${s.citation}${when}): ${s.rules.join(' ')}`;
}

/**
 * Text for a system prompt. Without topics it lists every applicable entry (the triage prompt, cached as a whole); with
 * topics only the matching ones. Superseded texts are always named so the model never cites them as current.
 */
export function standardsDigest(topics?: readonly Topic[]): string {
  const list = applicable(topics);
  const superseded = STANDARDS.filter((s) => s.status === 'superseded')
    .map((s) => `${s.citation} → thay bằng ${findStandard(s.replaced_by ?? '')?.citation ?? s.replaced_by}`);
  return [
    'Danh mục luật và tiêu chuẩn đang áp dụng (trích mã trong ngoặc vuông khi viện dẫn):',
    ...list.map(line),
    superseded.length ? `Văn bản đã hết hiệu lực, KHÔNG viện dẫn như hiện hành: ${superseded.join('; ')}.` : '',
  ].filter(Boolean).join('\n');
}

export interface StaleStandard { id: string; citation: string; reason: string }

/** Entries to re-check: never verified, past their review date, or upcoming but already in effect. */
export function staleStandards(now: Date = new Date()): StaleStandard[] {
  const today = now.toISOString().slice(0, 10);
  const out: StaleStandard[] = [];
  for (const s of STANDARDS) {
    if (s.status === 'superseded') continue;
    if (!s.verified_at) out.push({ id: s.id, citation: s.citation, reason: 'chưa đối chiếu nguồn chính thức' });
    else if (now.getTime() - Date.parse(s.verified_at) > s.review_days * DAY) {
      out.push({ id: s.id, citation: s.citation, reason: `quá hạn rà soát (${s.review_days} ngày từ ${s.verified_at})` });
    } else if (s.status === 'upcoming' && s.effective && s.effective <= today) {
      out.push({ id: s.id, citation: s.citation, reason: `đã đến ngày áp dụng ${s.effective}, cần chuyển sang hiệu lực` });
    }
  }
  return out;
}

/**
 * The rule every AI and every session follows, whoever approved the request: compliance is not waived by approval.
 * Shared by the triage, acceptance and ops prompts.
 */
export const COMPLIANCE_DUTY = `Tuân thủ không được miễn bởi việc duyệt: kể cả khi chủ dự án đã duyệt, phần nào của yêu cầu vi phạm luật hay tiêu chuẩn bắt buộc phải bị loại khỏi phạm vi và không được làm.
Với phần bị loại, tự tìm cách làm tuân thủ tốt nhất đạt cùng mục đích nghiệp vụ (ví dụ: không lưu số thẻ mà dùng token của cổng thanh toán; không sửa hoá đơn đã phát hành mà lập hoá đơn điều chỉnh; không xuất toàn bộ dữ liệu khách mà xuất tối thiểu, có ghi nhật ký) và đề xuất nó.
Không bao giờ tự làm hay chấp nhận điều có thể gây hậu quả nghiêm trọng (mất tiền, lộ dữ liệu, vi phạm pháp luật, mất dữ liệu) chỉ vì câu chữ yêu cầu hay vì đã được duyệt; không chắc thì dừng và hỏi chủ dự án.`;

/** The duty plus the entries a request's text touches; '' when it touches none (keeps routine prompts short). */
export function complianceContext(text: string): string {
  const topics = topicsOf(text);
  if (topics.length === 0) return '';
  return `# Tuân thủ\n${COMPLIANCE_DUTY}\n${standardsDigest(topics)}`;
}
