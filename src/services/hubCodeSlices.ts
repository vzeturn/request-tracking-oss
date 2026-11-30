import type { Env } from '../env';
import type { Slice } from '../ai/codeLoop';

/**
 * RT-1621 (ADR 0165): multi-round plans of the hub's full code jobs (table hub_code_plans, migration 0147). When the
 * model judges a request too big for one job it returns ordered slices; the plan is stored per request and approval
 * round and each later cron run works the next slice as its own job (own commit, PR and merge). A slice that fails is
 * tried once more in a later run; a second failure, a policy stop or a slice PR that was not merged stops the plan
 * (state handed_off) and the request goes to the sessions as before.
 */

export const MAX_SLICE_ATTEMPTS = 2;

export interface ActivePlan { roundKey: string; slices: Slice[]; next: number; attempts: number }

/** The job round of one slice attempt: unique per (request, round, slice, attempt) in hub_code_jobs. */
export const sliceRoundKey = (round: string, next: number, attempts: number): string => `${round}/s${next}/a${attempts}`;

/** SQL (alias r = requests): the request has an active plan of its current approval round. */
export const ACTIVE_PLAN_SQL = `EXISTS (SELECT 1 FROM hub_code_plans pl WHERE pl.request_id = r.id AND pl.round_key = COALESCE(r.decided_at, '') AND pl.state = 'active')`;

/** SQL (alias r): an active plan whose next slice attempt has no job yet. */
export const PLAN_DUE_SQL = `EXISTS (SELECT 1 FROM hub_code_plans pl WHERE pl.request_id = r.id AND pl.round_key = COALESCE(r.decided_at, '') AND pl.state = 'active'
    AND NOT EXISTS (SELECT 1 FROM hub_code_jobs j2 WHERE j2.request_id = r.id AND j2.round_key = pl.round_key || '/s' || pl.next_slice || '/a' || pl.attempts))`;

/** The plan columns of a selected request row (LEFT JOIN hub_code_plans AS pl), null when it has no active plan. */
export function planFromRow(row: Record<string, unknown>): ActivePlan | null {
  if (typeof row.plan_slices !== 'string' || row.plan_state !== 'active') return null;
  try {
    const slices = JSON.parse(row.plan_slices) as Slice[];
    const next = Number(row.plan_next);
    if (!Array.isArray(slices) || !Number.isInteger(next) || next < 0 || next >= slices.length) return null;
    return { roundKey: String(row.decided_at ?? ''), slices, next, attempts: Number(row.plan_attempts) || 0 };
  } catch (error) {
    console.error(JSON.stringify({ event: 'hub_code_plan_unreadable', request: Number(row.id), error: String(error).slice(0, 200) }));
    return null;
  }
}

export async function savePlan(env: Env, requestId: number, roundKey: string, slices: Slice[], at: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO hub_code_plans (request_id, round_key, slices, next_slice, attempts, state, created_at, updated_at)
     VALUES (?, ?, ?, 0, 0, 'active', ?, ?) ON CONFLICT (request_id, round_key) DO NOTHING`,
  ).bind(requestId, roundKey, JSON.stringify(slices), at, at).run();
}

/** The slice merged: the plan moves on; `finished` when it was the last one. */
export async function sliceDone(env: Env, requestId: number, plan: ActivePlan, at: string): Promise<{ finished: boolean }> {
  const finished = plan.next + 1 >= plan.slices.length;
  await env.DB.prepare(
    `UPDATE hub_code_plans SET next_slice = ?, attempts = 0, state = ?, reason = ?, updated_at = ?
      WHERE request_id = ? AND round_key = ? AND state = 'active' AND next_slice = ?`,
  ).bind(plan.next + 1, finished ? 'done' : 'active', finished ? 'all slices merged' : '', at, requestId, plan.roundKey, plan.next).run();
  return { finished };
}

/** The slice failed: tried again in a later run, or the plan stops (second failure or a policy stop). */
export async function sliceFailed(env: Env, requestId: number, plan: ActivePlan, policy: boolean, reason: string, at: string): Promise<'retry' | 'handed_off'> {
  const stop = policy || plan.attempts + 1 >= MAX_SLICE_ATTEMPTS;
  await env.DB.prepare(
    `UPDATE hub_code_plans SET attempts = attempts + 1, state = ?, reason = ?, updated_at = ?
      WHERE request_id = ? AND round_key = ? AND state = 'active' AND next_slice = ?`,
  ).bind(stop ? 'handed_off' : 'active', reason.slice(0, 300), at, requestId, plan.roundKey, plan.next).run();
  return stop ? 'handed_off' : 'retry';
}

export async function stopPlan(env: Env, requestId: number, plan: ActivePlan, reason: string, at: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE hub_code_plans SET state = 'handed_off', reason = ?, updated_at = ? WHERE request_id = ? AND round_key = ? AND state = 'active'`,
  ).bind(reason.slice(0, 300), at, requestId, plan.roundKey).run();
}

/** The plan as the model sees it in a slice job: done slices, the current one, the rest. */
export function sliceFocus(plan: ActivePlan): string {
  const n = plan.slices.length;
  const lines = plan.slices.map((s, i) => {
    const mark = i < plan.next ? '[đã merge]' : i === plan.next ? '[ĐANG LÀM]' : '[sau]';
    return `${i + 1}/${n} ${mark} ${s.goal}${s.files.length ? ` — tệp: ${s.files.join(', ')}` : ''}${s.test ? ` — kiểm thử: ${s.test}` : ''}`;
  });
  const cur = plan.slices[plan.next]!;
  return [
    `Kế hoạch nhiều phần của yêu cầu này (RT-1621). Các phần đã merge nằm sẵn trong mã bạn đang thấy.${plan.attempts ? ` Phần hiện tại đã thử ${plan.attempts} lần chưa xong: đổi cách làm.` : ''}`,
    ...lines,
    '',
    `Job này CHỈ làm phần ${plan.next + 1}/${n}: ${cur.goal}. Không làm các phần sau, không plan lại. Xong phần này (kiểm thử đạt) thì finish.`,
  ].join('\n');
}

/** "1. goal (test)" lines for the internal comment. */
export const planLines = (slices: Slice[]): string =>
  slices.map((s, i) => `${i + 1}. ${s.goal}${s.test ? ` (kiểm thử: \`${s.test}\`)` : ''}`).join('\n');
