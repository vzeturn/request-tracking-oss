import { requestCode, statusText, type Status } from '../shared';

export interface MailInput {
  requestId: number;
  title: string;
  status: Status;
  recipientName: string;
  headline: string;
  body?: string;
  url: string;
  /** The reader follows the partner's requests but did not file this one. */
  follower?: boolean;
  /** Work is under way but cannot move until the partner does what the body says. */
  waitingOnPartner?: boolean;
}

export interface MailContent { subject: string; html: string; text: string }

/** What the requester can do next, said in one line so the e-mail is useful without opening anything. */
const NEXT_STEP: Record<Status, string> = {
  submitted: 'Chủ dự án sẽ xem và duyệt. Bạn vẫn có thể mở yêu cầu để sửa hoặc bổ sung hình ảnh.',
  needs_info: 'Chúng tôi cần bạn bổ sung thông tin. Mở yêu cầu để trả lời rồi gửi lại.',
  approved: 'Yêu cầu đã được duyệt và sẽ sớm được xử lý.',
  in_progress: 'Yêu cầu đang được xử lý. Bạn có thể mở yêu cầu để xem tiến độ hoặc nhắn thêm.',
  delivered: 'Kết quả đã được bàn giao. Mở yêu cầu để kiểm tra rồi nghiệm thu, hoặc mở lại nếu chưa đạt.',
  accepted: 'Yêu cầu đã hoàn tất, bạn không cần làm gì thêm. Nếu thấy chưa đạt, bạn có thể mở lại yêu cầu bất cứ lúc nào.',
  rejected: 'Yêu cầu không được nhận. Nếu không đồng ý hoặc có thêm thông tin, mở yêu cầu và bấm "Đề nghị chủ dự án xem lại" kèm lý do; chủ dự án sẽ tự xem và quyết định.',
  cancelled: 'Yêu cầu đã hủy. Bạn có thể mở lại yêu cầu nếu vẫn cần.',
};

/** Statuses in which the request cannot move until the partner does something. */
const WAITS_FOR_PARTNER: readonly Status[] = ['needs_info', 'delivered'];
const WHY = {
  requester: 'Bạn nhận e-mail này vì đã gửi yêu cầu trên Request Tracking.',
  follower: 'Bạn nhận e-mail này vì theo dõi các yêu cầu của tổ chức mình trên Request Tracking.',
};
const REPLY_HINT = 'E-mail được gửi tự động, vui lòng trả lời ngay trên trang yêu cầu.';

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * One e-mail per update. The subject stays the same for a request so mail apps keep its updates in one thread;
 * what changed is the first line of the body, which is also what the inbox preview shows.
 */
export function requesterMail(input: MailInput): MailContent {
  const code = requestCode(input.requestId);
  const blocked = input.status === 'in_progress' && input.waitingOnPartner === true;
  const status = statusText(input.status, blocked ? 'partner' : '');
  const body = input.body ? clip(input.body.trim(), 1500) : '';
  const next = blocked ? 'Công việc đang chờ phía bạn. Mở yêu cầu để xem cần làm gì rồi trả lời tại đó.' : NEXT_STEP[input.status];
  const waiting = blocked || WAITS_FOR_PARTNER.includes(input.status);
  const why = `${input.follower ? WHY.follower : WHY.requester} ${REPLY_HINT}`;
  const text = [
    input.headline, body, '', `Trạng thái: ${status}`, waiting ? `CẦN BẠN XỬ LÝ: ${next}` : next, '',
    `Mở yêu cầu: ${input.url}`, '', why,
  ].filter((line, i, all) => line !== '' || all[i - 1] !== '').join('\n');
  const quoted = body
    ? `<div style="margin:12px 0 0;padding:10px 14px;border-left:3px solid #C9A227;background:#FAF7EF;color:#333;white-space:pre-wrap">${escapeHtml(body)}</div>`
    : '';
  const nextHtml = waiting
    ? `<div style="margin:16px 0;padding:12px 14px;border-radius:10px;background:#FFF4E5;color:#7A3E00"><div style="font-size:12px;font-weight:700;letter-spacing:.04em">CẦN BẠN XỬ LÝ</div>${escapeHtml(next)}</div>`
    : `<p style="margin:16px 0;color:#4A4860">${escapeHtml(next)}</p>`;
  const html =
    `<!doctype html><html lang="vi"><body style="margin:0;padding:24px 12px;background:#F4F2EC;font:15px/1.6 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1B1A2E">` +
    `<div style="max-width:520px;margin:0 auto;background:#FFFFFF;border-radius:12px;padding:24px">` +
    `<div style="font-size:13px;color:#6B6880">${code} · ${escapeHtml(status)}</div>` +
    `<h1 style="margin:4px 0 16px;font-size:18px;line-height:1.35">${escapeHtml(input.title)}</h1>` +
    `<div style="font-weight:600">${escapeHtml(input.headline)}</div>${quoted}${nextHtml}` +
    `<a href="${escapeHtml(input.url)}" style="display:inline-block;padding:12px 22px;border-radius:10px;background:#1B1A2E;color:#FFFFFF;text-decoration:none;font-weight:600">Mở yêu cầu</a>` +
    `<p style="margin:20px 0 0;font-size:12px;color:#8A879C">${escapeHtml(why)}</p>` +
    `</div></body></html>`;
  return { subject: `[${code}] ${clip(input.title, 120)}`, html, text };
}
