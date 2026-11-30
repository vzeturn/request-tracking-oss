import { csv, type Actor, type Env } from '../env';
import { modelFor } from '../ai/models';
import type { OpsClient } from '../ai/opsAgent';
import { MAX_PROPOSALS, planCallMaxUsd, proposeRequests } from '../ai/goalPlanner';
import { TERMINAL_STATUSES, requestCode } from '../shared';
import { dailyBudget, recordUsage, routeModel } from './aiusage';
import { normaliseTitle, systemCtx, titleSimilarity } from './aiLoop';
import { isoWeekLabel } from './autonomyCalc';
import { METRIC_LABELS, isGoalMetric, measureMetric, reached } from './goalMetrics';
import type { GoalRow, GoalStatus } from './goals';
import { DAY, vnDate } from './performanceCalc';
import { createRequest } from './requests';
import { isOwnerMode } from './ownerMode';
import { raiseOwnerAlert } from './ownerAlerts';
import { getSetting, setSetting } from './settings';

/**
 * The goal jobs of the cron (RT-0520, ADR 0100).
 *
 * goal_measure (daily, no model call): once per Vietnam day every open goal gets today's sample, and stops when the
 * target is reached, the deadline has passed or its budget is spent. Each stop is a guarded status change
 * (`WHERE status = 'open'`), so it is announced once; a failed announcement is retried on later runs.
 *
 * goal_plan (weekly, pausable): once per ISO week per goal, the planner proposes at most MAX_PROPOSALS child requests.
 * Hard caps: the hub-wide spend of kind 'goal' over the last 7 days never passes GOAL_WEEKLY_CAP_USD (a call is made only
 * when its worst case still fits), each goal stops at its own budget, and at most MAX_PLANS_PER_TICK goals are planned
 * per cron tick.
 */

export const GOAL_WEEKLY_CAP_USD = 3;
export const MAX_PLANS_PER_TICK = 5;
export const MAX_MEASURES_PER_TICK = 50;
/** A goal with this many open children gets no new proposal (and no call) until some close. */
export const MAX_OPEN_CHILDREN = 6;
export const MAX_NOTIFY_ATTEMPTS = 3;
const MEASURED_KEY = 'goal_measure_done_on';
const KNOWLEDGE_MAX = 6_000;
const SIMILAR = 0.8;
const TERMINAL_SQL = TERMINAL_STATUSES.map((s) => `'${s}'`).join(', ');

/** Files the planner's proposals; an agent, so createRequest takes them as AI proposals (origin 'ai_self'). */
export const GOAL_PLANNER: Actor = { kind: 'agent', id: 'system:goal-planner', name: 'Trợ lý AI (mục tiêu)', source: 'mcp' };

type StopStatus = Exclude<GoalStatus, 'open' | 'closed'>;
const STOP_LABELS: Record<StopStatus, string> = {
  reached: 'đã đạt mục tiêu',
  budget_exhausted: 'đã dùng hết ngân sách AI',
  expired: 'đã quá hạn mà chưa đạt',
};

const iso = (now: number): string => new Date(now).toISOString();

// ---------- notification ----------

async function mailOwner(env: Env, subject: string, text: string): Promise<boolean> {
  if (!env.EMAIL || !env.EMAIL_FROM) return false;
  let sent = false;
  for (const [index, address] of csv(env.OWNER_EMAILS).entries()) {
    try {
      await env.EMAIL.send({ from: { email: env.EMAIL_FROM, name: 'Request Tracking' }, to: address, subject, text, html: `<p>${text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`).replace(/\n/g, '<br>')}</p>` });
      sent = true;
    } catch (error) {
      console.warn(JSON.stringify({ event: 'goal_mail_failed', recipient: index, error: String(error).slice(0, 200) }));
    }
  }
  return sent;
}

export function stopMessage(env: Env, goal: Pick<GoalRow, 'id' | 'title' | 'project_id' | 'metric' | 'target' | 'last_value' | 'spent_usd' | 'budget_usd' | 'deadline'>, status: StopStatus): { subject: string; text: string } {
  const label = isGoalMetric(goal.metric) ? METRIC_LABELS[goal.metric] : goal.metric;
  const subject = `Mục tiêu ${STOP_LABELS[status]}: ${goal.title.slice(0, 120)}`;
  const text = [
    `🎯 Mục tiêu "${goal.title.slice(0, 200)}" (dự án ${goal.project_id}) ${STOP_LABELS[status]} và tự dừng.`,
    `${label}: ${goal.last_value ?? 'chưa đo'} (mục tiêu ${goal.target}, hạn ${goal.deadline}). AI đã dùng $${goal.spent_usd.toFixed(2)}/$${goal.budget_usd.toFixed(2)}.`,
    `${env.PUBLIC_URL}/metrics?tab=goals`,
  ].join('\n');
  return { subject, text };
}

/**
 * Announces a stop to the owner: a read-once info toast in the app (ADR 0117) and an e-mail (Discord carries only
 * decision cards since ADR 0116). No e-mail configured means toast only ('stored'). Returns the e-mail channel used;
 * throws when every owner address failed.
 */
async function announce(env: Env, goal: GoalRow, status: StopStatus): Promise<string> {
  const message = stopMessage(env, goal, status);
  await raiseOwnerAlert(env, { playbook: 'hub_notice', title: message.subject, detail: message.text, dedupe: `goal_stop:${goal.id}` });
  if (await mailOwner(env, message.subject, message.text)) return 'email';
  if (env.EMAIL && env.EMAIL_FROM && csv(env.OWNER_EMAILS).length > 0) throw new Error('goal stop mail failed for every owner address');
  return 'stored';
}

async function notifyStop(env: Env, goalId: number, now: number): Promise<boolean> {
  const goal = await env.DB.prepare('SELECT * FROM goals WHERE id = ?').bind(goalId).first<GoalRow>();
  if (!goal || goal.status === 'open' || goal.status === 'closed' || goal.notified_at) return false;
  // Claimed by the attempt counter, so two overlapping runs never announce the same stop twice.
  const claim = await env.DB.prepare('UPDATE goals SET notify_attempts = notify_attempts + 1 WHERE id = ? AND notified_at IS NULL AND notify_attempts = ?')
    .bind(goal.id, goal.notify_attempts).run();
  if ((claim.meta.changes ?? 0) === 0) return false;
  try {
    const via = await announce(env, goal, goal.status);
    await env.DB.prepare('UPDATE goals SET notified_at = ?, notified_via = ? WHERE id = ?').bind(iso(now), via, goal.id).run();
    console.info(JSON.stringify({ event: 'goal_stopped_notified', goal: goal.id, status: goal.status, via }));
    return true;
  } catch (error) {
    console.error(JSON.stringify({ event: 'goal_notify_failed', goal: goal.id, attempt: goal.notify_attempts + 1, error: String(error).slice(0, 300) }));
    return false;
  }
}

/** The guarded stop: only an open goal moves, so the stop (and its announcement) happens once. */
export async function stopGoal(env: Env, goalId: number, status: StopStatus, note: string, now: number): Promise<boolean> {
  const result = await env.DB.prepare(
    "UPDATE goals SET status = ?, status_note = ?, closed_at = ?, updated_at = ? WHERE id = ? AND status = 'open'",
  ).bind(status, note.slice(0, 500), iso(now), iso(now), goalId).run();
  if ((result.meta.changes ?? 0) === 0) return false;
  console.info(JSON.stringify({ event: 'goal_stopped', goal: goalId, status }));
  await notifyStop(env, goalId, now);
  return true;
}

// ---------- daily measurement ----------

export interface MeasureRun { day: string; measured: number; stopped: number; failed: number; renotified: number }

export async function runGoalMeasure(env: Env, now: number): Promise<MeasureRun> {
  const today = vnDate(now);
  const out: MeasureRun = { day: today, measured: 0, stopped: 0, failed: 0, renotified: 0 };
  // Stops whose announcement failed are retried every run, a few times at most.
  const { results: unsent } = await env.DB.prepare(
    `SELECT id FROM goals WHERE status IN ('reached', 'budget_exhausted', 'expired') AND notified_at IS NULL AND notify_attempts < ?
      ORDER BY id LIMIT 10`,
  ).bind(MAX_NOTIFY_ATTEMPTS).all<{ id: number }>();
  for (const { id } of unsent) if (await notifyStop(env, id, now)) out.renotified += 1;

  if ((await getSetting(env, MEASURED_KEY)) === today) return out;
  const { results: goals } = await env.DB.prepare(
    `SELECT * FROM goals WHERE status = 'open' AND (last_measured_on IS NULL OR last_measured_on < ?) ORDER BY id LIMIT ${MAX_MEASURES_PER_TICK}`,
  ).bind(today).all<GoalRow>();
  const errors: string[] = [];
  for (const goal of goals) {
    try {
      const value = isGoalMetric(goal.metric) ? await measureMetric(env, goal.metric, goal.project_id, now) : null;
      await env.DB.batch([
        env.DB.prepare('INSERT INTO goal_samples (goal_id, day, value) VALUES (?, ?, ?) ON CONFLICT (goal_id, day) DO UPDATE SET value = excluded.value')
          .bind(goal.id, today, value),
        env.DB.prepare('UPDATE goals SET last_value = ?, last_measured_on = ?, baseline = COALESCE(baseline, ?), updated_at = ? WHERE id = ?')
          .bind(value, today, value, iso(now), goal.id),
      ]);
      out.measured += 1;
      const status: StopStatus | null = reached(value, goal.target, goal.direction) ? 'reached'
        : goal.spent_usd >= goal.budget_usd ? 'budget_exhausted'
        : today > goal.deadline ? 'expired' : null;
      if (status) {
        const note = status === 'reached' ? `Đạt ${value} ngày ${today} (mục tiêu ${goal.target}).`
          : status === 'expired' ? `Quá hạn ${goal.deadline}; giá trị cuối ${value ?? 'chưa đo'}.`
          : `Đã dùng $${goal.spent_usd.toFixed(2)}/$${goal.budget_usd.toFixed(2)}.`;
        if (await stopGoal(env, goal.id, status, note, now)) out.stopped += 1;
      }
    } catch (error) {
      out.failed += 1;
      errors.push(`${goal.id}: ${String(error).slice(0, 200)}`);
      // Marked as measured anyway, so one broken goal is not read again on every tick of the day.
      await env.DB.prepare('UPDATE goals SET last_measured_on = ? WHERE id = ?').bind(today, goal.id).run();
      console.error(JSON.stringify({ event: 'goal_measure_failed', goal: goal.id, error: String(error) }));
    }
  }
  if (goals.length < MAX_MEASURES_PER_TICK) await setSetting(env, MEASURED_KEY, today, iso(now));
  console.info(JSON.stringify({ event: 'goal_measure', ...out }));
  if (errors.length > 0) throw new Error(`goal measurement failed for ${errors.length} goal(s): ${errors.join('; ')}`);
  return out;
}

// ---------- weekly planning ----------

export interface PlanRun { week: string; planned: number; filed: number; skipped: number; capped: boolean }

/** Hub-wide spend of kind 'goal' over the last 7 days, in USD. */
export async function goalSpend7d(env: Env, now: number): Promise<number> {
  const row = await env.DB.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM ai_usage WHERE kind = 'goal' AND created_at >= ?")
    .bind(iso(now - 7 * DAY)).first<{ usd: number }>();
  return Number(row?.usd ?? 0);
}

interface OpenRequest { id: number; title: string; origin_key: string }

async function fileChild(env: Env, goal: GoalRow, proposal: { title: string; description: string; reason: string }, open: OpenRequest[], now: number): Promise<number | null> {
  const title = proposal.title.trim().slice(0, 150);
  const reason = proposal.reason.trim().slice(0, 600);
  if (title.length < 5 || reason.length < 10) return null;
  const key = normaliseTitle(title);
  const duplicate = open.find((r) => r.origin_key === key || titleSimilarity(r.title, title) >= SIMILAR);
  if (duplicate) {
    console.info(JSON.stringify({ event: 'goal_proposal_duplicate', goal: goal.id, duplicate_of: duplicate.id }));
    return null;
  }
  // Owner mode (RT-0712, ADR 0109): the hub's AI stands in for the owner, so an owner-approval goal files no hold.
  const hold = goal.approval === 'owner' && !(await isOwnerMode(env, now));
  const footer = hold
    ? '_Đề xuất do trợ lý AI lập cho một mục tiêu của chủ dự án (RT-0520): chỉ chủ dự án duyệt._'
    : '_Đề xuất do trợ lý AI lập cho một mục tiêu của chủ dự án (RT-0520): duyệt theo chính sách tự duyệt của dự án._';
  const description = [
    proposal.description.trim().slice(0, 8_000) || title,
    `**Mục tiêu:** ${goal.title.slice(0, 200)} (${isGoalMetric(goal.metric) ? METRIC_LABELS[goal.metric] : goal.metric} → ${goal.target}, hạn ${goal.deadline})`,
    `**Lý do:** ${reason}`,
    footer,
  ].join('\n\n');
  const pending: Promise<unknown>[] = [];
  try {
    const created = await createRequest(systemCtx(env, GOAL_PLANNER, pending), {
      project_id: goal.project_id, type: 'change', priority: 'normal', title,
      description, business_reason: reason,
      acceptance_criteria: `Việc làm xong và được kiểm tra trên sản phẩm đang chạy; chỉ số "${isGoalMetric(goal.metric) ? METRIC_LABELS[goal.metric] : goal.metric}" được theo dõi hằng ngày trên trang Mục tiêu.`,
    }, { origin: 'ai_self', originKey: key, ownerHold: hold });
    await Promise.allSettled(pending);
    await env.DB.prepare('INSERT INTO goal_requests (goal_id, request_id, reason, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .bind(goal.id, created.id, reason, iso(now)).run();
    open.push({ id: created.id, title, origin_key: key });
    return created.id;
  } catch (error) {
    console.error(JSON.stringify({ event: 'goal_proposal_invalid', goal: goal.id, error: String(error).slice(0, 300) }));
    return null;
  }
}

export async function runGoalPlan(env: Env, now: number, client: OpsClient | null): Promise<PlanRun> {
  const week = isoWeekLabel(vnDate(now));
  const out: PlanRun = { week, planned: 0, filed: 0, skipped: 0, capped: false };
  if (!client) return out;
  const { results: goals } = await env.DB.prepare(
    `SELECT * FROM goals WHERE status = 'open' AND last_planned_week <> ? ORDER BY last_planned_week, id LIMIT ${MAX_PLANS_PER_TICK}`,
  ).bind(week).all<GoalRow>();
  for (const goal of goals) {
    if (goal.spent_usd >= goal.budget_usd) {
      await stopGoal(env, goal.id, 'budget_exhausted', `Đã dùng $${goal.spent_usd.toFixed(2)}/$${goal.budget_usd.toFixed(2)}.`, now);
      out.skipped += 1;
      continue;
    }
    const route = await routeModel(env, 'goals.plan', 'goal', now, planCallMaxUsd(modelFor(env, 'goals.plan')));
    const worst = planCallMaxUsd(route.model);
    // The hard weekly cap (acceptance 5): a call is made only while its worst case still fits under it.
    if ((await goalSpend7d(env, now)) + worst > GOAL_WEEKLY_CAP_USD) {
      out.capped = true;
      console.warn(JSON.stringify({ event: 'goal_plan_capped', week, cap_usd: GOAL_WEEKLY_CAP_USD }));
      break;
    }
    if (!(await dailyBudget(env, 'goal', now)).ok) {
      out.capped = true;
      console.warn(JSON.stringify({ event: 'goal_plan_budget', week }));
      break;
    }
    const { results: open } = await env.DB.prepare(
      `SELECT id, title, origin_key FROM requests WHERE project_id = ? AND status NOT IN (${TERMINAL_SQL}) ORDER BY id DESC LIMIT 500`,
    ).bind(goal.project_id).all<OpenRequest>();
    const { results: children } = await env.DB.prepare(
      `SELECT r.id, r.title FROM goal_requests g JOIN requests r ON r.id = g.request_id
        WHERE g.goal_id = ? AND r.status NOT IN (${TERMINAL_SQL}) ORDER BY r.id DESC LIMIT 50`,
    ).bind(goal.id).all<{ id: number; title: string }>();
    // Claimed for the week before the call: a re-run or an overlapping tick never pays for the same goal twice.
    const claim = await env.DB.prepare("UPDATE goals SET last_planned_week = ? WHERE id = ? AND status = 'open' AND last_planned_week <> ?")
      .bind(week, goal.id, week).run();
    if ((claim.meta.changes ?? 0) === 0) continue;
    if (children.length >= MAX_OPEN_CHILDREN) {
      out.skipped += 1;
      continue;
    }
    const knowledge = await env.DB.prepare('SELECT p.name, COALESCE(k.summary, \'\') AS summary FROM projects p LEFT JOIN project_knowledge k ON k.project_id = p.id WHERE p.id = ?')
      .bind(goal.project_id).first<{ name: string; summary: string }>();
    const { results: samples } = await env.DB.prepare('SELECT day, value FROM goal_samples WHERE goal_id = ? ORDER BY day DESC LIMIT 14')
      .bind(goal.id).all<{ day: string; value: number | null }>();
    let answer;
    try {
      answer = await proposeRequests(client, route.model, {
        goal: {
          title: goal.title, metric_label: isGoalMetric(goal.metric) ? METRIC_LABELS[goal.metric] : goal.metric, direction: goal.direction,
          target: goal.target, deadline: goal.deadline, baseline: goal.baseline, last_value: goal.last_value,
        },
        project: { id: goal.project_id, name: knowledge?.name ?? goal.project_id, knowledge: (knowledge?.summary ?? '').slice(0, KNOWLEDGE_MAX) },
        samples: samples.reverse(), open_children: children.map((c) => c.title),
      });
    } catch (error) {
      console.error(JSON.stringify({ event: 'goal_plan_failed', goal: goal.id, error: String(error).slice(0, 300) }));
      continue;
    }
    out.planned += 1;
    const cost = answer.usage?.costUsd ?? 0;
    if (answer.usage) await recordUsage(env, 'goal', answer.usage, route);
    await env.DB.prepare('UPDATE goals SET spent_usd = spent_usd + ?, updated_at = ? WHERE id = ?').bind(cost, iso(now), goal.id).run();
    const proposals = (answer.value?.proposals ?? []).slice(0, MAX_PROPOSALS);
    if (!answer.value) console.warn(JSON.stringify({ event: 'goal_plan_unreadable', goal: goal.id, stop: answer.stop }));
    for (const proposal of proposals) {
      const id = await fileChild(env, goal, proposal, open, now);
      if (id !== null) {
        out.filed += 1;
        console.info(JSON.stringify({ event: 'goal_child_filed', goal: goal.id, request: requestCode(id) }));
      }
    }
    if (goal.spent_usd + cost >= goal.budget_usd) {
      await stopGoal(env, goal.id, 'budget_exhausted', `Đã dùng $${(goal.spent_usd + cost).toFixed(2)}/$${goal.budget_usd.toFixed(2)}.`, now);
    }
  }
  console.info(JSON.stringify({ event: 'goal_plan', ...out }));
  return out;
}
