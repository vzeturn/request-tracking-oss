import { z } from 'zod';
import { AppError, forbidden, invalid, notFound } from '../env';
import { TERMINAL_STATUSES, requestCode } from '../shared';
import { isStaff, type Ctx } from './context';
import { GOAL_METRICS, METRIC_LABELS, measureMetric, type GoalMetric } from './goalMetrics';
import { vnDate } from './performanceCalc';

/**
 * Goals (RT-0520, ADR 0100): CRUD for the owner and the AI agent. Partners and viewers are refused, and so is a
 * capture session: goals carry the owner's AI budget and plans across a project.
 */

export const GOAL_STATUSES = ['open', 'reached', 'budget_exhausted', 'expired', 'closed'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];
/** Per-goal AI budget bounds; the hub-wide weekly cap for planning is GOAL_WEEKLY_CAP_USD (goalRuns.ts). */
export const MIN_BUDGET_USD = 0.5;
export const MAX_BUDGET_USD = 20;
/** Days of samples shown with a goal (the progress line). */
export const SAMPLE_DAYS = 120;
const LIST_MAX = 100;

export interface GoalRow {
  id: number; project_id: string; title: string; metric: GoalMetric; direction: 'up' | 'down'; baseline: number | null;
  target: number; deadline: string; budget_usd: number; spent_usd: number; approval: 'owner' | 'policy'; status: GoalStatus;
  status_note: string; last_value: number | null; last_measured_on: string | null; last_planned_week: string;
  notified_at: string | null; notified_via: string; notify_attempts: number;
  created_by: string; created_at: string; updated_at: string; closed_at: string | null;
}
export interface GoalSample { day: string; value: number | null }
export interface GoalChild { id: number; code: string; title: string; status: string; reason: string; created_at: string }
export interface GoalView extends Omit<GoalRow, 'notify_attempts'> {
  metric_label: string; project_name: string; samples: GoalSample[]; children: GoalChild[]; open_children: number;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(DATE, 'Ngày theo dạng YYYY-MM-DD.').refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), 'Ngày không hợp lệ.');
const money = z.number().finite().min(MIN_BUDGET_USD, `Ngân sách ít nhất ${MIN_BUDGET_USD} USD.`).max(MAX_BUDGET_USD, `Ngân sách tối đa ${MAX_BUDGET_USD} USD.`);

export const GoalCreateSchema = z.object({
  project_id: z.string().trim().min(1).max(80),
  title: z.string().trim().min(5, 'Tên mục tiêu ít nhất 5 ký tự.').max(200),
  metric: z.enum(GOAL_METRICS),
  direction: z.enum(['up', 'down']),
  target: z.number().finite().min(0).max(1e12),
  deadline: day,
  budget_usd: money,
  approval: z.enum(['owner', 'policy']).default('owner'),
}).strict();

export const GoalUpdateSchema = z.object({
  title: z.string().trim().min(5).max(200).optional(),
  direction: z.enum(['up', 'down']).optional(),
  target: z.number().finite().min(0).max(1e12).optional(),
  deadline: day.optional(),
  budget_usd: money.optional(),
  approval: z.enum(['owner', 'policy']).optional(),
}).strict();

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) fields[String(issue.path[0] ?? '_')] ??= issue.message;
  throw invalid('Thông tin mục tiêu chưa hợp lệ.', fields);
}

/** Owner and agent only; a capture session never, whatever its account's role. */
export function assertGoalAccess(ctx: Ctx): void {
  if (ctx.actor.scope !== undefined || !isStaff(ctx)) throw forbidden('Chỉ chủ dự án quản lý mục tiêu.');
}

const today = (now: number): string => vnDate(now);

async function loadGoal(ctx: Ctx, id: number): Promise<GoalRow> {
  if (!Number.isInteger(id) || id <= 0) throw invalid('Mã mục tiêu không hợp lệ.');
  const row = await ctx.env.DB.prepare('SELECT * FROM goals WHERE id = ?').bind(id).first<GoalRow>();
  if (!row) throw notFound('Không tìm thấy mục tiêu.');
  return row;
}

async function viewOf(ctx: Ctx, goal: GoalRow, now: number): Promise<GoalView> {
  const db = ctx.env.DB;
  const since = vnDate(now - SAMPLE_DAYS * 86_400_000);
  const [samples, children, project] = await Promise.all([
    db.prepare('SELECT day, value FROM goal_samples WHERE goal_id = ? AND day >= ? ORDER BY day').bind(goal.id, since).all<GoalSample>(),
    db.prepare(
      `SELECT r.id, r.title, r.status, g.reason, g.created_at FROM goal_requests g JOIN requests r ON r.id = g.request_id
        WHERE g.goal_id = ? ORDER BY g.created_at DESC, r.id DESC LIMIT 50`,
    ).bind(goal.id).all<Omit<GoalChild, 'code'>>(),
    db.prepare('SELECT name FROM projects WHERE id = ?').bind(goal.project_id).first<{ name: string }>(),
  ]);
  const { notify_attempts: _attempts, ...rest } = goal;
  const kids = children.results.map((c) => ({ ...c, code: requestCode(c.id) }));
  return {
    ...rest, metric_label: METRIC_LABELS[goal.metric] ?? goal.metric, project_name: project?.name ?? goal.project_id,
    samples: samples.results, children: kids,
    open_children: kids.filter((c) => !(TERMINAL_STATUSES as readonly string[]).includes(c.status)).length,
  };
}

export async function listGoals(ctx: Ctx, filter: { project?: string; status?: string } = {}, now = Date.now()): Promise<GoalView[]> {
  assertGoalAccess(ctx);
  const project = filter.project?.trim() || null;
  const status = filter.status?.trim() || null;
  if (status && !(GOAL_STATUSES as readonly string[]).includes(status)) throw invalid('Trạng thái mục tiêu không hợp lệ.');
  const { results } = await ctx.env.DB.prepare(
    `SELECT * FROM goals WHERE (?1 IS NULL OR project_id = ?1) AND (?2 IS NULL OR status = ?2)
      ORDER BY status = 'open' DESC, deadline, id DESC LIMIT ${LIST_MAX}`,
  ).bind(project, status).all<GoalRow>();
  return Promise.all(results.map((g) => viewOf(ctx, g, now)));
}

export async function getGoal(ctx: Ctx, id: number, now = Date.now()): Promise<GoalView> {
  assertGoalAccess(ctx);
  return viewOf(ctx, await loadGoal(ctx, id), now);
}

export async function createGoal(ctx: Ctx, raw: unknown, now = Date.now()): Promise<GoalView> {
  assertGoalAccess(ctx);
  const input = parse(GoalCreateSchema, raw);
  if (input.deadline <= today(now)) throw invalid('Hạn phải sau hôm nay.', { deadline: 'Hạn phải sau hôm nay.' });
  const project = await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ? AND active = 1').bind(input.project_id).first();
  if (!project) throw invalid('Dự án không tồn tại hoặc đã ngừng.', { project_id: 'Dự án không tồn tại hoặc đã ngừng.' });
  // The baseline is the first reading; a failed reading leaves it to the daily measurement.
  let baseline: number | null = null;
  try {
    baseline = await measureMetric(ctx.env, input.metric, input.project_id, now);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'goal_baseline_failed', project: input.project_id, metric: input.metric, error: String(error) }));
  }
  const at = new Date(now).toISOString();
  const result = await ctx.env.DB.prepare(
    `INSERT INTO goals (project_id, title, metric, direction, baseline, target, deadline, budget_usd, approval, last_value,
       last_measured_on, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    input.project_id, input.title, input.metric, input.direction, baseline, input.target, input.deadline, input.budget_usd,
    input.approval, baseline, null, ctx.actor.name, at, at,
  ).run();
  const id = result.meta.last_row_id as number;
  if (baseline !== null) {
    await ctx.env.DB.prepare('INSERT INTO goal_samples (goal_id, day, value) VALUES (?, ?, ?) ON CONFLICT (goal_id, day) DO NOTHING')
      .bind(id, today(now), baseline).run();
  }
  console.info(JSON.stringify({ event: 'goal_created', goal: id, project: input.project_id, metric: input.metric, by: ctx.actor.id }));
  return getGoal(ctx, id, now);
}

/**
 * Edits a goal. A reached or closed goal is final. A goal that stopped for its budget or deadline opens again when the
 * edit removes that reason (a larger budget, a later deadline), and its next stop is announced again.
 */
export async function updateGoal(ctx: Ctx, id: number, raw: unknown, now = Date.now()): Promise<GoalView> {
  assertGoalAccess(ctx);
  const patch = parse(GoalUpdateSchema, raw);
  const goal = await loadGoal(ctx, id);
  if (goal.status === 'reached' || goal.status === 'closed') {
    throw new AppError(409, 'CONFLICT', 'Mục tiêu đã kết thúc; tạo mục tiêu mới nếu cần.');
  }
  if (patch.deadline !== undefined && patch.deadline <= today(now)) throw invalid('Hạn phải sau hôm nay.', { deadline: 'Hạn phải sau hôm nay.' });
  const next = { ...goal, ...patch };
  const reopen = (goal.status === 'budget_exhausted' && next.spent_usd < next.budget_usd)
    || (goal.status === 'expired' && next.deadline > today(now));
  const at = new Date(now).toISOString();
  const result = await ctx.env.DB.prepare(
    `UPDATE goals SET title = ?1, direction = ?2, target = ?3, deadline = ?4, budget_usd = ?5, approval = ?6, updated_at = ?7,
       status = CASE WHEN ?8 THEN 'open' ELSE status END,
       status_note = CASE WHEN ?8 THEN '' ELSE status_note END,
       notified_at = CASE WHEN ?8 THEN NULL ELSE notified_at END,
       notified_via = CASE WHEN ?8 THEN '' ELSE notified_via END,
       notify_attempts = CASE WHEN ?8 THEN 0 ELSE notify_attempts END
     WHERE id = ?9 AND status = ?10`,
  ).bind(next.title, next.direction, next.target, next.deadline, next.budget_usd, next.approval, at, reopen ? 1 : 0, id, goal.status).run();
  if ((result.meta.changes ?? 0) === 0) throw new AppError(409, 'CONFLICT', 'Mục tiêu vừa đổi trạng thái. Tải lại rồi thử lại.');
  return getGoal(ctx, id, now);
}

/** Closes a goal by hand. Open children stay as they are: each is its own request. */
export async function closeGoal(ctx: Ctx, id: number, raw: unknown = {}, now = Date.now()): Promise<GoalView> {
  assertGoalAccess(ctx);
  const note = typeof (raw as { note?: unknown })?.note === 'string' ? ((raw as { note: string }).note).trim().slice(0, 500) : '';
  const goal = await loadGoal(ctx, id);
  if (goal.status === 'closed') return getGoal(ctx, id, now);
  const at = new Date(now).toISOString();
  await ctx.env.DB.prepare("UPDATE goals SET status = 'closed', status_note = ?, closed_at = ?, updated_at = ? WHERE id = ? AND status <> 'closed'")
    .bind(note || `Đóng bởi ${ctx.actor.name}`, at, at, id).run();
  return getGoal(ctx, id, now);
}
