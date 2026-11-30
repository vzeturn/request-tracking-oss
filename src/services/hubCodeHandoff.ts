import type { Env } from '../env';
import type { Step } from '../ai/codeLoop';

/**
 * RT-1621 (ADR 0173): what a full code job may hand back, and what it passes on instead. Pure rules of the loop
 * (hubCodeFull.ts) plus the one read the hub's delivery needs.
 * - A hand-back must name what is missing (a source or reference file, a credential, a session-only risk). One without
 *   it is refused once, with the list of what is not a reason (money or migration work in the risky lane, size, an item
 *   the documents mark as unverified); a second hand-back is always taken, so a job never spins on it.
 * - Behaviour implemented from the documents that only a real store, device or person can confirm is not a reason to
 *   stop: the model lists it in `checks` when it finishes; the lines go to the pull request, the request note and the
 *   job row, and the hub's delivery passes them on as partner_check.
 * - A request the router sized above one job starts with a hint to plan, so it is cut into slices, not handed back.
 */

export const MAX_CHECKS = 8;
const CHECK_CHARS = 300;
const one = (text: string, n: number): string => text.replace(/\s+/g, ' ').trim().slice(0, n);

/** '' when the hand-back is taken; else the text the model sees instead (one refusal per job). */
export function handoffRefusal(step: Pick<Step, 'missing'>, refused: number): string {
  if (refused > 0 || step.missing.trim().length >= 3) return '';
  return [
    'Từ chối handoff: chưa ghi missing. Hub chỉ nhận handoff khi (a) thiếu thật mã nguồn hoặc tài liệu tham chiếu (đã list/search kỹ; ghi đúng đường dẫn hay tên tài liệu),',
    '(b) cần một khoá hay thông tin đăng nhập (ghi tên), hoặc (c) việc là rủi ro chỉ phiên dự án xử lý (ghi rõ rủi ro nào).',
    'Không phải lý do: việc lớn hay nhiều phần (chọn plan), mục ghi "chưa kiểm chứng" hay "cần kiểm trên cửa hàng thật" (làm theo hành vi đã ghi trong tài liệu rồi ghi vào checks khi finish), tìm vài lần chưa thấy (đổi cách tìm).',
    'Nếu vẫn đúng (a), (b) hoặc (c): chọn handoff lần nữa và ghi missing.',
  ].join(' ');
}

/** The reason kept on the job, the request note and the routing miss: why, and what is missing. */
export function handoffReason(step: Pick<Step, 'reason' | 'missing'>): string {
  const reason = one(step.reason, 300) || 'mô hình thấy việc cần phiên dự án';
  const missing = one(step.missing, 300);
  return missing ? `${reason} — còn thiếu: ${missing}` : `${reason} — không nêu được thứ còn thiếu`;
}

/** The finish step's open checks: short single lines, no blanks or repeats, at most MAX_CHECKS. */
export function cleanChecks(checks: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const c of checks ?? []) {
    const line = one(String(c), CHECK_CHARS).replace(/^[-*\d.)\s]+/, '');
    if (line && !out.includes(line)) out.push(line);
  }
  return out.slice(0, MAX_CHECKS);
}

/** The line a new job of a request the router sized above one job starts with ('' otherwise). */
export function planHint(lane: unknown, hours: unknown, slices: unknown): string {
  if (lane !== 'hub_plan') return '';
  const h = Number(hours);
  const n = Number(slices);
  const size = [Number.isFinite(h) && h > 0 ? `khoảng ${h} giờ` : '', Number.isInteger(n) && n > 1 ? `${n} phần` : ''].filter(Boolean).join(', ');
  return `Bộ định tuyến ước lượng việc này lớn hơn một lượt việc${size ? ` (${size})` : ''}: đọc mã vừa đủ để hiểu rồi chọn plan sớm, trước khi sửa; không handoff vì việc lớn.`;
}

/** The open checks of the done jobs of the request's current approval round (whole job, retries and slices), oldest first. */
export async function openChecks(env: Env, requestId: number): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT j.checks FROM hub_code_jobs j JOIN requests r ON r.id = j.request_id
      WHERE j.request_id = ? AND j.state = 'done' AND j.checks <> ''
        AND (j.round_key = COALESCE(r.decided_at, '') OR j.round_key LIKE COALESCE(r.decided_at, '') || '/%')
      ORDER BY j.id`,
  ).bind(requestId).all<{ checks: string }>();
  const lines: string[] = [];
  for (const row of results) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.checks);
    } catch (error) {
      console.warn(JSON.stringify({ event: 'hub_code_checks_unreadable', request_id: requestId, error: String(error).slice(0, 200) }));
      continue;
    }
    if (Array.isArray(parsed)) lines.push(...parsed.filter((c): c is string => typeof c === 'string'));
  }
  return cleanChecks(lines).slice(0, MAX_CHECKS);
}

/** The partner_check block of the open checks ('' when none). */
export function checksBlock(checks: readonly string[]): string {
  if (checks.length === 0) return '';
  return ['Hub làm theo hành vi đã ghi trong tài liệu; cần người có cửa hàng hoặc thiết bị thật xác nhận:', ...checks.map((c) => `- ${c}`)].join('\n');
}
