import type { Actor, Env } from '../env';
import type { OpsClient } from '../ai/opsAgent';
import { pickWaitOption } from '../ai/waitPicker';
import { dailyBudget, recordUsage } from './aiusage';
import { eventStmt, type Ctx } from './context';
import { readThresholds } from './autonomyThresholds';
import { isOwnerMode } from './ownerMode';
import { waitFingerprint } from './ownerWaits';
import { parseOptions } from './requests';
import { SELF_ASKED_EVENT } from './selfAccept';
import { getSetting } from './settings';
import { planWait, STOP_TEXT, type WaitPlan } from './waitingOwnerPlan';
import { addComment, answerOption } from './workflow';

/**
 * RT-1527 (ADR 0164): the hub clears the questions still waiting on the owner by itself while owner mode runs, instead
 * of the owner tapping each one. Runs after owner_wait_release (RT-0937), so it sees only what that job left: hub
 * acceptance questions (self-accept, two send-backs) and session questions it kept for acceptance or owner-act wording.
 * For each wait older than WAIT_MIN_MS with options: the plan (waitingOwnerPlan.ts) stops on the owner's hard-stop set
 * and tags it once, or picks an option (recommended/first, else the cheap model under the triage budget), which is
 * answered as the owner's tap (answerOption: resume, accept or reopen, and the answer wakes the request), then recorded
 * as an internal comment "Hub chose: <option> because <reason>". Setting `hub_waiting_owner_sweep` = "off" switches it off.
 */
export const WAITING_OWNER_SWEEP_KEY = 'hub_waiting_owner_sweep';
export const WAIT_MIN_MS = 10 * 60_000;
export const CHOSE_EVENT = 'waiting_owner_hub_chose';
export const KEPT_EVENT = 'waiting_owner_kept';
/** The same question answered this many times in LOOP_WINDOW_MS means the answer does not settle it: the owner looks. */
export const LOOP_REPEATS = 2;
export const LOOP_WINDOW_MS = 24 * 3600_000;
/** At most this many model picks per run, each under the triage day budget. */
export const MAX_AI_PICKS = 3;
const SCAN_LIMIT = 50;

/** Owner-kind, so its tap answers a wait on the owner; a system id, so it is never read as the owner in person. */
export const ACTOR: Actor = { kind: 'owner', id: 'system:waiting-owner-sweep', name: 'AI hub (chọn thay chủ dự án)', source: 'web' };

export interface WaitingOwnerDeps { client?: OpsClient | null }
export interface WaitingOwnerRun { off: boolean; checked: number; chose: number; kept: number; skipped: number; failed: number; ai_picks: number }

interface WaitRow {
  id: number; status: string; waiting_note: string | null; waiting_options: string | null; owner_hold: number | null;
  updated_at: string; wait_since: string | null;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

async function seen(env: Env, id: number, kind: string, detail: string, since: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = ? AND detail = ? AND created_at >= ?')
    .bind(id, kind, detail, since).first<{ n: number }>();
  return row?.n ?? 0;
}

async function taggedSince(env: Env, id: number, detail: string, since: string): Promise<boolean> {
  return !!(await env.DB.prepare('SELECT 1 AS x FROM events WHERE request_id = ? AND kind = ? AND substr(detail, 1, ?) = ? AND created_at >= ? LIMIT 1')
    .bind(id, KEPT_EVENT, detail.length, detail, since).first());
}

async function candidates(env: Env): Promise<WaitRow[]> {
  // A step-up tap and an open decision card have their own flows (RT-0712, RT-0864): left to them.
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.status, r.waiting_note, r.waiting_options, r.owner_hold, r.updated_at,
            (SELECT MAX(e.created_at) FROM events e WHERE e.request_id = r.id AND e.kind IN ('waiting', ?)) AS wait_since
       FROM requests r
      WHERE r.waiting_on = 'owner' AND r.waiting_options <> '' AND r.status IN ('in_progress', 'delivered')
        AND NOT EXISTS (SELECT 1 FROM cloud_stepups s WHERE s.request_id = r.id AND s.status = 'pending')
        AND NOT EXISTS (SELECT 1 FROM decision_asks d WHERE d.request_id = r.id AND d.status = 'open')
      ORDER BY r.id LIMIT ?`,
  ).bind(SELF_ASKED_EVENT, SCAN_LIMIT).all<WaitRow>();
  return results ?? [];
}

type Resolved = { kind: 'choose'; index: number; reason: string } | { kind: 'stop'; stop: keyof typeof STOP_TEXT; why: string } | { kind: 'skip' };

/** Turns an ask_ai plan into a pick (or a skip when the model is off, out of budget or answers outside the list). */
async function resolve(env: Env, plan: WaitPlan, row: WaitRow, options: string[], now: number, deps: WaitingOwnerDeps, run: WaitingOwnerRun): Promise<Resolved> {
  if (plan.kind === 'defer') return { kind: 'skip' }; // RT-1598: the self-accept re-plans it
  if (plan.kind !== 'ask_ai') return plan;
  if (!deps.client || run.ai_picks >= MAX_AI_PICKS) return { kind: 'skip' };
  const budget = await dailyBudget(env, 'triage', now);
  if (!budget.ok) {
    console.info(JSON.stringify({ event: 'waiting_owner_ai_budget', request: row.id, spent: budget.spent, limit: budget.limit }));
    return { kind: 'skip' };
  }
  run.ai_picks += 1;
  const answer = await pickWaitOption(deps.client, env, row.waiting_note ?? '', options, plan.candidates);
  if (answer.usage) await recordUsage(env, 'triage', answer.usage);
  const pick = answer.value;
  if (!pick || !plan.candidates.includes(pick.index)) {
    console.warn(JSON.stringify({ event: 'waiting_owner_ai_no_pick', request: row.id, stop: answer.stop, index: pick?.index ?? null }));
    return { kind: 'stop', stop: 'person', why: 'không có phương án khuyến nghị rõ và mô hình rẻ không chọn được phương án hợp lệ' };
  }
  return { kind: 'choose', index: pick.index, reason: `mô hình rẻ (${answer.model}) chọn: ${clip(pick.reason.trim(), 200)}` };
}

async function keep(ctx: Ctx, row: WaitRow, stop: keyof typeof STOP_TEXT, why: string, print: string, since: string, at: string): Promise<boolean> {
  const detail = clip(`${stop}|${print}`, 300);
  if (await taggedSince(ctx.env, row.id, detail, since)) return false; // tagged once per wait
  // An event, not a comment: an owner-kind comment on an open wait would itself count as the owner's answer.
  await eventStmt(ctx, row.id, KEPT_EVENT, clip(`${detail} — giữ cho chủ dự án: ${why}`, 600), at).run();
  return true;
}

async function choose(ctx: Ctx, row: WaitRow, options: string[], index: number, reason: string, print: string, at: string): Promise<void> {
  const option = options[index]!;
  // Logged first, so a failure after it still counts toward the loop guard and is never retried in a tight loop.
  await eventStmt(ctx, row.id, CHOSE_EVENT, clip(`${print}|${option}`, 300), at).run();
  await answerOption(ctx, row.id, index);
  // After the tap: an owner-kind comment while the wait is open would itself count as the answer.
  await addComment(ctx, row.id, { body: clip(`Hub chose: ${option} because ${reason} (RT-1527, chế độ chủ dự án).`, 1000), internal: true });
}

export async function runWaitingOwnerSweep(env: Env, now: number = Date.now(), deps: WaitingOwnerDeps = {}): Promise<WaitingOwnerRun> {
  const run: WaitingOwnerRun = { off: false, checked: 0, chose: 0, kept: 0, skipped: 0, failed: 0, ai_picks: 0 };
  if ((await getSetting(env, WAITING_OWNER_SWEEP_KEY)).trim().toLowerCase() === 'off' || !(await isOwnerMode(env, now))) {
    run.off = true;
    return run;
  }
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: ACTOR, defer: (work) => { pending.push(work); } };
  const at = new Date(now).toISOString();
  const proxy = (await readThresholds(env, now)).deviceLines !== null;
  for (const row of await candidates(env)) {
    run.checked += 1;
    const since = row.wait_since ?? row.updated_at;
    if (Date.parse(since) > now - WAIT_MIN_MS) { run.skipped += 1; continue; }
    const options = parseOptions(row.waiting_options);
    const note = row.waiting_note ?? '';
    const print = waitFingerprint(note);
    try {
      const plan = planWait({ status: row.status, note, options, ownerHold: Number(row.owner_hold ?? 0) === 1, proxy });
      let next = await resolve(env, plan, row, options, now, deps, run);
      if (next.kind === 'choose' && (await seen(env, row.id, CHOSE_EVENT, clip(`${print}|${options[next.index]}`, 300), new Date(now - LOOP_WINDOW_MS).toISOString())) >= LOOP_REPEATS) {
        next = { kind: 'stop', stop: 'person', why: `hub đã chọn cho đúng câu hỏi này ${LOOP_REPEATS} lần trong 24 giờ mà vẫn quay lại` };
      }
      if (next.kind === 'skip') { run.skipped += 1; continue; }
      if (next.kind === 'stop') {
        if (await keep(ctx, row, next.stop, next.why, print, since, at)) run.kept += 1; else run.skipped += 1;
        continue;
      }
      await choose(ctx, row, options, next.index, next.reason, print, at);
      run.chose += 1;
    } catch (error) {
      run.failed += 1;
      console.error(JSON.stringify({ event: 'waiting_owner_sweep_failed', request: row.id, error: String(error) }));
    }
  }
  await Promise.allSettled(pending);
  console.info(JSON.stringify({ event: 'waiting_owner_sweep', ...run }));
  return run;
}
