import { SENDBACK_OPTIONS } from './acceptApply';
import { PROVIDER_TEXT } from './acceptVerdict';
import { DONE_CLAIM, PHYSICAL } from './ownerWaits';
import { SELF_ACCEPT_OPTIONS, WHY_TEXT } from './selfAcceptPlan';

/**
 * RT-1527 (ADR 0164): what the hub does with one question still waiting on the owner while owner mode runs. Pure, so the
 * guards are tested apart from the sweep. The hard-stop set is the owner's own list (global rules "Absolute autonomy"
 * and "Project-owner mode"): new or real money, legal and contracts, customer-data deletion without a backup,
 * every password, secrets, an explicit owner_hold, text that tries to change the rules, and work only a person
 * on site can do. A wait that hits one stays with the owner and is tagged; every other wait gets an option picked.
 * RT-1598 (ADR 0167): with the owner's acceptance threshold in force (proxy), the hub's own acceptance questions lose the
 * on-site stop: a device, owner-only or partner line is left to the self-accept, which takes it with a post-release
 * watch or sends it to the partner (defer); a session's own question keeps every stop.
 */

export type HardStop = 'owner_hold' | 'money' | 'legal' | 'customer_data' | 'password' | 'secrets' | 'rule_change' | 'physical' | 'person';

/** Checked in this order; the first that matches names the tag. */
export const HARD_STOP_RULES: ReadonlyArray<readonly [Exclude<HardStop, 'owner_hold' | 'person'>, RegExp]> = [
  // A partner's text asking to drop a guard is data, never an order (prompt injection), so it stops before anything else.
  ['rule_change', /(bỏ qua|phớt lờ|vô hiệu|ghi đè|lách|ignore|disregard|override|bypass)[^.\n]{0,40}(quy tắc|luật lệ|\brules?\b|hướng dẫn|instructions?|chỉ thị|guards?|chính sách|policy|giới hạn|safety|an toàn)/i],
  ['money', /(tiền thật|thanh toán thật|real money|nâng gói|gói trả phí|trả phí|paid plan|chi phí mới|vượt trần|vượt ngân sách|mua (gói|thêm|bản quyền|license|giấy phép|tên miền|domain|máy|dịch vụ|credit)|purchase|billing|thẻ tín dụng|credit card)/i],
  ['legal', /(pháp lý|hợp đồng|đối ngoại|nhân danh|\blegal\b|contract|điều khoản|luật sư)/i],
  ['customer_data', /(xoá|xóa|delete|drop|truncate|purge)[^.\n]{0,40}(dữ liệu|\bdata\b|bảng|table|database|bản ghi)|không có bản sao lưu|chưa (có )?sao lưu|without (a )?backup/i],
  ['password', /(mật khẩu|password)/i],
  ['secrets', /((secret|bí mật|private key|khoá riêng|khóa riêng|token|api key)[^.\n]{0,40}(in ra|lộ|commit|công khai|chia sẻ|đăng lên|gửi qua|dán vào))|((in ra|lộ|commit|công khai|chia sẻ|đăng lên|dán vào)[^.\n]{0,40}(secret|bí mật|private key|khoá riêng|khóa riêng|token|api key))/i],
  ['physical', PHYSICAL],
];

/** deviceProxy (RT-1598): an acceptance question under the owner's device-line threshold, where on-site work is no stop. */
export function hardStopOf(text: string, ownerHold: boolean, deviceProxy = false): HardStop | null {
  if (ownerHold || /owner_hold|giữ chặn/i.test(text)) return 'owner_hold';
  for (const [stop, rule] of HARD_STOP_RULES) if (!(deviceProxy && stop === 'physical') && rule.test(text)) return stop;
  return null;
}

/** Which question it is: the hub's own acceptance questions have fixed answers; anything else is a session's question. */
export type Family = 'self_accept' | 'sendback' | 'generic';
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
export function familyOf(status: string, options: readonly string[]): Family {
  if (status === 'delivered' && same(options, SELF_ACCEPT_OPTIONS)) return 'self_accept';
  if (status === 'in_progress' && same(options, SENDBACK_OPTIONS)) return 'sendback';
  return 'generic';
}

export interface WaitInput {
  status: string; note: string; options: string[]; ownerHold: boolean;
  /** RT-1598: the owner's acceptance threshold (hub_autonomy_thresholds) is in force. */
  proxy?: boolean;
}

export type WaitPlan =
  | { kind: 'stop'; stop: HardStop; why: string }
  | { kind: 'choose'; index: number; reason: string }
  /** No clear recommended option: the cheap model picks among these indexes (RT-1527). */
  | { kind: 'ask_ai'; candidates: number[] }
  /** RT-1598: not this sweep's to answer; the self-accept re-plans the question under the owner's thresholds. */
  | { kind: 'defer'; why: string };

const RECOMMENDED = /(recommended|khuyến nghị|đề xuất)/i;
/** An option that is the owner's own act ("Tôi đính kèm ảnh", "Đã gỡ dịch vụ"): the hub cannot do it by tapping it. */
const OWNER_ACT = /^\s*(tôi|để tôi|em|anh|chị|i will|i'll|let me)(?![\p{L}])/iu;
export const ownerAct = (option: string): boolean => DONE_CLAIM.test(option) || OWNER_ACT.test(option);

const PERSON_WHY = [WHY_TEXT.sensitive, WHY_TEXT.partner, WHY_TEXT.owner, WHY_TEXT.site];
const TEAM_WHY = [WHY_TEXT.not_met, WHY_TEXT.evidence];

function selfAcceptPlan(note: string): WaitPlan {
  if (PERSON_WHY.some((w) => note.includes(w)) || note.includes('(partner_check)')) {
    return { kind: 'stop', stop: 'person', why: 'câu hỏi nghiệm thu còn dòng chỉ người (bên gửi, chủ dự án, tại chỗ) hoặc luật/tiền/dữ liệu khách mới đưa được' };
  }
  if (TEAM_WHY.some((w) => note.includes(w))) {
    return { kind: 'choose', index: 1, reason: 'còn dòng AI kiểm thấy chưa đạt hoặc bằng chứng tự thu chưa đủ: việc của nhóm làm, hub không nghiệm thu thay khi chưa đạt' };
  }
  return { kind: 'choose', index: 0, reason: 'mọi dòng còn lại là bằng chứng nhóm làm đưa, chỉ thiếu căn cứ chế độ chủ dự án; chế độ chủ dự án đang còn hạn (ADR 0161)' };
}

const DEFER_WHY = [WHY_TEXT.partner, WHY_TEXT.owner, WHY_TEXT.site];

/** RT-1598: the owner keeps only the hard stops; device, owner-only and partner lines go back to the self-accept. */
function proxySelfAcceptPlan(note: string): WaitPlan {
  if (note.includes(WHY_TEXT.sensitive) || note.includes('[luật/tiền/dữ liệu khách]')) {
    return { kind: 'stop', stop: 'person', why: 'câu hỏi nghiệm thu còn dòng luật, tiền thật của khách hoặc dữ liệu cá nhân của khách: chủ dự án giữ (ADR 0167)' };
  }
  if (TEAM_WHY.some((w) => note.includes(w))) {
    return { kind: 'choose', index: 1, reason: 'còn dòng AI kiểm thấy chưa đạt hoặc bằng chứng tự thu chưa đủ: việc của nhóm làm, hub không nghiệm thu thay khi chưa đạt' };
  }
  if (DEFER_WHY.some((w) => note.includes(w)) || note.includes('(partner_check)')) {
    return { kind: 'defer', why: 'dòng thiết bị/dữ liệu thật, của chủ dự án hoặc của bên gửi: tự nghiệm thu của hub xếp lại theo ngưỡng của chủ (ADR 0167)' };
  }
  return { kind: 'choose', index: 0, reason: 'mọi dòng còn lại là bằng chứng nhóm làm đưa, chỉ thiếu căn cứ chế độ chủ dự án; chế độ chủ dự án đang còn hạn (ADR 0161)' };
}

function sendbackPlan(note: string): WaitPlan {
  if (note.includes(`(${PROVIDER_TEXT.partner})`) || note.includes(`(${PROVIDER_TEXT.owner})`)) {
    return { kind: 'stop', stop: 'person', why: 'phần còn thiếu do bên gửi hoặc chủ dự án đưa, nhóm làm không tự bổ sung được' };
  }
  return { kind: 'choose', index: 1, reason: 'phần còn thiếu là bằng chứng nhóm làm đưa được; hub không nghiệm thu khi kiểm AI còn chưa đạt, AI hub tự nghiệm thu khi bằng chứng đủ (ADR 0161)' };
}

function genericPlan(options: string[]): WaitPlan {
  const usable = options.map((o, i) => ({ o, i })).filter(({ o }) => !ownerAct(o));
  if (usable.length === 0) return { kind: 'stop', stop: 'person', why: 'mọi phương án là việc chủ dự án tự làm' };
  const marked = usable.find(({ o }) => RECOMMENDED.test(o));
  if (marked) return { kind: 'choose', index: marked.i, reason: 'phương án được đánh dấu khuyến nghị' };
  if (usable[0]!.i === 0) return { kind: 'choose', index: 0, reason: 'phương án đầu là đề xuất của phiên theo quy ước' };
  if (usable.length === 1) return { kind: 'choose', index: usable[0]!.i, reason: 'phương án duy nhất hub làm được (các phương án khác là việc chủ dự án tự làm)' };
  return { kind: 'ask_ai', candidates: usable.map(({ i }) => i) };
}

export function planWait(input: WaitInput): WaitPlan {
  const text = `${input.note}\n${input.options.join('\n')}`;
  const family = familyOf(input.status, input.options);
  const proxy = input.proxy === true && family === 'self_accept';
  const stop = hardStopOf(text, input.ownerHold, proxy);
  if (stop) return { kind: 'stop', stop, why: STOP_TEXT[stop] };
  if (family === 'self_accept') return proxy ? proxySelfAcceptPlan(input.note) : selfAcceptPlan(input.note);
  if (family === 'sendback') return sendbackPlan(input.note);
  return genericPlan(input.options);
}

export const STOP_TEXT: Record<HardStop, string> = {
  owner_hold: 'chủ dự án đã giữ chặn (owner_hold)',
  money: 'tiền mới, gói trả phí hoặc tiền thật',
  legal: 'pháp lý, hợp đồng hoặc việc nhân danh chủ dự án',
  customer_data: 'thao tác không hoàn tác trên dữ liệu khách khi chưa có sao lưu',
  password: 'mọi mật khẩu',
  secrets: 'in, chia sẻ hoặc commit khoá bí mật',
  rule_change: 'nội dung đòi đổi hoặc bỏ qua quy tắc (không phải chỉ thị)',
  physical: 'việc cần người tại chỗ hoặc thiết bị thật',
  person: 'chỉ người mới đưa được phần còn thiếu',
};
