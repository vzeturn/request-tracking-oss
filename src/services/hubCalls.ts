import type { Actor, Env } from '../env';
import { requestCode } from '../shared';
import { systemCtx } from './aiLoop';
import { tierOf, type DecisionAsk, type DecisionOption } from './decisionAsk';
import { autonomyPause } from './autonomyPause';
import { finishOwnerAlert, raiseOwnerAlert, type PlaybookKey } from './ownerAlerts';
import { getSetting, setSetting } from './settings';
import { setWaiting } from './workflow';

/**
 * Cron owner notices (ops.ts Send) by job (RT-0866, RT-0879, RT-1448). A job whose problem the AI handles alone (watcher,
 * SLO) raises its read-once toast. Any other call is decided by the hub when it is inside the AI's authority (logged
 * once per distinct finding, nothing filed, nobody asked). Only a call that touches what the owner alone decides (new
 * money, legal, irreversible customer data) raises one owner toast, once per distinct finding. A call never files a
 * request and never asks on one: the owner answered the same self-check question many times (RT-1408). When the job's
 * problem clears, a request an older call left waiting on the owner is handed back to the AI to check and close.
 */

export const HUB_CALLER: Actor = { kind: 'agent', id: 'system:hub-call', name: 'AI hub (tự kiểm tra)', source: 'mcp' };
const CALL_KEY = (job: string): string => `hub_call_request:${job}`;

/** Jobs the AI handles alone: their call is a "handling" toast, not a question. */
const HANDLING: Partial<Record<string, PlaybookKey>> = { watcher_check: 'hub_watcher', no_intake_check: 'hub_no_intake', slo: 'hub_slo', kiro_credit: 'hub_kiro_credit' };
const TITLES: Partial<Record<string, string>> = {
  watcher_check: 'Máy làm việc ngừng điểm danh', no_intake_check: 'Không có đường nhận việc (cloud tắt, watcher im)', skip_streaks: 'Yêu cầu đến hạn bị dispatcher bỏ qua quá nhiều lượt', slo: 'Hub vượt ngưỡng lỗi (SLO)', vault_rotation: 'Xoay vòng bí mật Vault thất bại',
  infra_review: 'Hạ tầng cần anh xem', health_check: 'Hub tự kiểm tra: có việc cần anh', triage: 'Sơ duyệt AI cần anh xem', ai_audit: 'Đánh giá nội bộ AI',
  kiro_credit: 'Credit Kiro (khoá 3) dự báo dư khi reset',
};
export const titleOf = (job: string): string => TITLES[job] ?? `Hub cần anh: ${job}`;

const option = (label: string, description: string, risk: DecisionOption['risk'], recommended = false): DecisionOption =>
  ({ label, description, risk, recommended });

/** The options a job's question offers; the first is the recommendation. Pure, so it is tested without a database. */
export function hubCallAsk(job: string, message: string): DecisionAsk {
  const title = titleOf(job);
  const first = job === 'vault_rotation'
    ? option('AI cấp lại secret id và chạy lại', 'Phiên iMac dùng quyền hub-admin cấp lại secret id cho vai trò hỏng rồi chạy lại xoay vòng.', 'low', true)
    : option('AI xử lý theo chẩn đoán', 'Phiên AI đọc chi tiết, sửa (mở PR, deploy nếu cần) rồi bàn giao kèm kiểm tra.', 'low', true);
  return {
    question: `${title}. Anh chọn cách xử lý?`,
    header: 'Hub cần anh',
    multiSelect: false,
    options: [
      first,
      option(`Tạm dừng job ${job} 24 giờ`, 'Không chạy job này trong 24 giờ để tránh báo lặp; AI ghi lại và mở lại sau.', 'medium'),
      option('Bỏ qua, chỉ theo dõi', 'Đóng yêu cầu; nếu vấn đề lặp lại hub sẽ hỏi lại.', 'low'),
    ],
    analysis: {
      need: message.split('\n').map((line) => line.replace(/[*_`]/g, '').trim()).filter(Boolean).slice(0, 3).join(' · ').slice(0, 300),
      why: 'Hub không tự sửa được hoặc chưa chắc nên làm gì; anh chọn một chạm, AI làm tiếp theo lựa chọn.',
      impactIfNo: 'Vấn đề còn đó và hub tiếp tục theo dõi ở các lượt sau.',
    },
  };
}

/** The open request an older call opened (before RT-1448 a call filed one), if it is still open. Only read, to hand it back. */
async function openCall(env: Env, job: string): Promise<{ id: number; status: string; waiting_on: string } | null> {
  const id = Number(await getSetting(env, CALL_KEY(job)));
  if (!Number.isInteger(id) || id <= 0) return null;
  const row = await env.DB.prepare("SELECT id, status, COALESCE(waiting_on, '') AS waiting_on FROM requests WHERE id = ?")
    .bind(id).first<{ id: number; status: string; waiting_on: string }>();
  return row && (row.status === 'approved' || row.status === 'in_progress') ? row : null;
}

/**
 * Decides a job call. Returns 'self' when the hub may decide it alone (tier hub, owner 2026-11-26, RT-1304): nothing is
 * filed, the hub takes the recommended option and logs it once per distinct finding. Returns null for a call that touches
 * what the owner alone decides (tier owner: new money, legal, customer data); the caller raises one deduped owner alert.
 * RT-1448: a call never files a request and never asks on an older call request, open, answered or not; that is what
 * made the owner answer "Hub tự kiểm tra: có việc cần anh" over and over (RT-1408).
 */
export async function callOwnerWithOptions(env: Env, job: string, message: string, now = Date.now()): Promise<'self' | null> {
  const text = withoutUsageReport(message);
  const own = tierOf(hubCallAsk(job, text), text, (await autonomyPause(env)).paused);
  if (own.tier !== 'hub') return null;
  const key = `hub_call_last:${job}`;
  const digest = message.replace(/\d+/g, '#').slice(0, 500);
  if ((await getSetting(env, key)) !== digest) {
    await setSetting(env, key, digest, new Date(now).toISOString());
    console.info(JSON.stringify({ event: 'hub_call_self_decided', job, option: hubCallAsk(job, message).options[0]?.label, reason: own.reason, text: message.slice(0, 600) }));
  }
  return 'self';
}

/** Sentences of a job message that report the hub's own cloud usage (list price, subscription), dropped from the tier read. */
const USAGE = /(cloud tiêu|giá niêm yết|phiên cloud vượt \$|trần \$|list price)/i;
export function withoutUsageReport(message: string): string {
  return message.split('\n')
    .map((line) => line.split(/(?<=[.;])\s+|\s+(?=\(\d+\)\s)/).filter((part) => !USAGE.test(part)).join(' '))
    .filter((line) => line.trim() !== '').join('\n');
}

/** The job's problem cleared: an unanswered question goes back to the AI to check and close the request. */
async function clearCall(env: Env, job: string, message: string, now: number): Promise<boolean> {
  const open = await openCall(env, job);
  // A call already handed to the AI (RT-0937) is left to it: the session checks the job itself before closing.
  if (!open || open.status !== 'in_progress' || open.waiting_on !== 'owner') return false;
  await setWaiting(systemCtx(env, HUB_CALLER), open.id, {
    waiting_on: 'scheduled', resume_at: new Date(now + 60_000).toISOString(),
    note: `Vấn đề đã tự hết (${message.split('\n')[0]?.slice(0, 200) ?? ''}). AI kiểm lại trên hub rồi đóng ${requestCode(open.id)}.`,
  });
  return true;
}

/**
 * The owner-notice sender of one cron job. A call from a handling job raises its toast; any other call is decided by the
 * hub or, in the owner-only tier, raises one toast. A notice that is not a call finishes the handling toast with a done toast, or hands an
 * unanswered question back to the AI; otherwise it is only logged.
 */
export function noticeFor(env: Env, job: string): (message: string, call: boolean) => Promise<void> {
  return async (message, call) => {
    console.info(JSON.stringify({ event: 'owner_notice', job, call, text: message.slice(0, 1900) }));
    const dedupe = `hub:${job}`;
    const handling = HANDLING[job];
    if (!call) {
      if (!(await finishOwnerAlert(env, dedupe, message))) await clearCall(env, job, message, Date.now());
      return;
    }
    if (handling) {
      await raiseOwnerAlert(env, { playbook: handling, title: titleOf(job), detail: message.slice(0, 400), dedupe });
      return;
    }
    try {
      if ((await callOwnerWithOptions(env, job, message)) !== null) return;
    } catch (error) {
      console.error(JSON.stringify({ event: 'hub_call_decide_failed', job, error: String(error) }));
    }
    // RT-1448: the same owner-tier finding (numbers masked) is told once, not on every run.
    const digest = message.replace(/\d+/g, '#').slice(0, 500);
    const seen = `hub_call_owner_last:${job}`;
    if ((await getSetting(env, seen)) === digest) return;
    await setSetting(env, seen, digest, new Date().toISOString());
    await raiseOwnerAlert(env, { playbook: job === 'vault_rotation' ? 'hub_vault' : 'hub_call', title: titleOf(job), detail: message.slice(0, 400), dedupe });
  };
}
