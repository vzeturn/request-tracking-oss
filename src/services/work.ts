import { forbidden, invalid, monthOf, notFound, nowIso } from '../env';
import {
  COUNTED_KINDS, TASK_STATUSES, TASK_STATUS_LABELS, WORK_KINDS, requestCode,
  type RequestDetail, type TaskStatus, type WorkKind, type WorkLogDto,
} from '../shared';
import { notify } from './notify';
import { baselineDay, costBaseline } from './costRollup';
import { withMeasuredAi } from './costAi';
import { latestRun, type LatestRun } from './measuredAi';
import { billedOrg } from '../deployment';
import { UNBLOCK_ACTOR, assertReleasedToAgent, billingOrg, canSeeBilling, eventStmt, isStaff, type Ctx } from './context';
import { getRequest, loadRow } from './requests';
import { withIdempotency } from './idempotency';
import { buildCostModel, type DoneRequest, laborRates, type CostLog, type CostModel, type StatementAssumptions, type StatementIn, type StatementLineIn } from './costModel';
import { hubCloud } from './cloudCost';
import { rateMultiplierFor } from './urgentBilling';

function hours(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10_000) throw invalid(`${field} phải là số giờ hợp lệ.`);
  return Math.round(parsed * 100) / 100;
}

export interface TaskInput { title?: string; status?: string; estimate_hours?: unknown; note?: string }

export async function addTask(ctx: Ctx, requestId: number, input: TaskInput): Promise<RequestDetail> {
  if (!isStaff(ctx)) throw forbidden();
  assertReleasedToAgent(ctx, await loadRow(ctx, requestId));
  const title = (input.title ?? '').trim();
  if (title.length < 3 || title.length > 300) throw invalid('Tên công việc cần 3–300 ký tự.', { title: '3–300 ký tự.' });
  const at = nowIso();
  const db = ctx.env.DB;
  await db.batch([
    db.prepare(
      `INSERT INTO tasks (request_id, title, status, estimate_hours, note, created_by, created_at, updated_at)
       VALUES (?, ?, 'todo', ?, ?, ?, ?, ?)`,
    ).bind(requestId, title, hours(input.estimate_hours, 'estimate_hours'), (input.note ?? '').trim(), ctx.actor.name, at, at),
    db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').bind(at, requestId),
    eventStmt(ctx, requestId, 'task_added', title, at),
  ]);
  notify(ctx, requestId, `${ctx.actor.name} thêm công việc`, title, { progress: true });
  return getRequest(ctx, requestId);
}

/**
 * A task built for a hub wait (RT-0339) that is done or cancelled makes the waiting request due now: the watcher or the
 * cloud hands it back to its project session, which reads the task's outcome and continues.
 */
function unblockStmts(ctx: Ctx, task: Record<string, unknown>, status: string | undefined, title: string, at: string): D1PreparedStatement[] {
  const waiter = task.unblocks_request_id as number | null;
  if (!waiter || (status !== 'done' && status !== 'cancelled')) return [];
  const db = ctx.env.DB;
  const due = "id = ? AND waiting_on = 'hub' AND waiting_blocked_by = ? AND status = 'in_progress' AND waiting_until = ''";
  const builder = task.request_id as number;
  const detail = `${requestCode(builder)}: ${title} ${status === 'done' ? 'xong' : 'đã hủy'}, AI làm tiếp`;
  return [
    db.prepare(`INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) SELECT id, ?, ?, 'answered', ?, ? FROM requests WHERE ${due}`)
      .bind(UNBLOCK_ACTOR.name, UNBLOCK_ACTOR.kind, detail, at, waiter, builder),
    // A due schedule, as for an owner's answer: the cloud dispatcher takes only those (see resumeHubWaits).
    db.prepare(`UPDATE requests SET waiting_on = 'scheduled', waiting_note = ?, waiting_until = ?, waiting_options = '', waiting_blocked_by = NULL, updated_at = ? WHERE ${due}`)
      .bind(`${detail}.`, at, at, waiter, builder),
  ];
}

/** Changes a task; cancelling is `status: 'cancelled'` with a note saying why. */
export async function updateTask(ctx: Ctx, taskId: number, input: TaskInput): Promise<RequestDetail> {
  if (!isStaff(ctx)) throw forbidden();
  const db = ctx.env.DB;
  const task = await db.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first<Record<string, unknown>>();
  if (!task) throw notFound('Không tìm thấy công việc');
  const requestId = task.request_id as number;
  assertReleasedToAgent(ctx, await loadRow(ctx, requestId));
  const sets: string[] = [];
  const binds: unknown[] = [];
  const changes: string[] = [];
  if (input.title !== undefined) {
    const title = input.title.trim();
    if (title.length < 3 || title.length > 300) throw invalid('Tên công việc cần 3–300 ký tự.', { title: '3–300 ký tự.' });
    sets.push('title = ?'); binds.push(title); changes.push('tên');
  }
  if (input.status !== undefined) {
    if (!(TASK_STATUSES as readonly string[]).includes(input.status)) throw invalid('Trạng thái công việc không hợp lệ.');
    if (input.status === 'cancelled' && !(input.note ?? '').trim()) {
      throw invalid('Hủy công việc cần ghi lý do.', { note: 'Nhập lý do hủy.' });
    }
    sets.push('status = ?'); binds.push(input.status);
    changes.push(`→ ${TASK_STATUS_LABELS[input.status as TaskStatus]}`);
  }
  if (input.estimate_hours !== undefined) {
    sets.push('estimate_hours = ?'); binds.push(hours(input.estimate_hours, 'estimate_hours')); changes.push('ước tính');
  }
  if (input.note !== undefined) { sets.push('note = ?'); binds.push(input.note.trim().slice(0, 2000)); }
  if (sets.length === 0) return getRequest(ctx, requestId);
  const at = nowIso();
  const title = (input.title ?? (task.title as string)).trim();
  await db.batch([
    db.prepare(`UPDATE tasks SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).bind(...binds, at, taskId),
    db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').bind(at, requestId),
    eventStmt(ctx, requestId, 'task_updated', `${title} ${changes.join(', ')}`.trim(), at),
    ...unblockStmts(ctx, task, input.status, title, at),
  ]);
  notify(
    ctx, requestId, `${ctx.actor.name} cập nhật công việc`,
    `${title} ${changes.join(', ')}${input.note ? `\n${input.note.trim()}` : ''}`, { progress: true },
  );
  return getRequest(ctx, requestId);
}

export interface WorkLogInput {
  request_id?: number | null; project_id?: string; task_id?: number | null; kind?: string;
  description?: string; hours?: unknown; amount_vnd?: unknown; month?: string;
}

/** Rates for a log of `month` on a project of `org`: that month's statement, else the latest one (see laborRates). */
async function ratesFor(ctx: Ctx, month: string, org: string): Promise<{ labor: number; design: number }> {
  const row = await ctx.env.DB.prepare(
    'SELECT month, payload FROM cost_statements ORDER BY (month = ?) DESC, month DESC LIMIT 1',
  ).bind(month).first<{ month: string; payload: string }>();
  let statement: { month: string; assumptions?: StatementAssumptions } | null = null;
  if (row) {
    try {
      statement = { month: row.month, assumptions: (JSON.parse(row.payload) as StatementIn).assumptions };
    } catch (error) {
      // A statement we cannot parse must not block logging work; the published default rate applies.
      console.error(JSON.stringify({ at: 'work.ratesFor', month: row.month, error: String(error) }));
    }
  }
  return laborRates(statement, month, org === billedOrg(ctx.env));
}

/**
 * Records work or cost against a request (or a project when no request applies). With an idempotency key a repeat of
 * the same call returns the first work log instead of recording a second one (RT-0367).
 */
export async function logWork(ctx: Ctx, input: WorkLogInput, idempotencyKey?: string): Promise<WorkLogDto> {
  return withIdempotency(ctx.env, `log_work:${ctx.actor.id}`, idempotencyKey, input, () => recordWork(ctx, input));
}

async function recordWork(ctx: Ctx, input: WorkLogInput): Promise<WorkLogDto> {
  if (!isStaff(ctx)) throw forbidden();
  const kind = input.kind ?? 'labor';
  if (!(WORK_KINDS as readonly string[]).includes(kind)) throw invalid('Loại chi phí không hợp lệ.');
  const description = (input.description ?? '').trim();
  if (description.length < 5 || description.length > 1000) throw invalid('Mô tả công việc cần 5–1000 ký tự.');
  const db = ctx.env.DB;
  let projectId = input.project_id ?? '';
  const requestId = input.request_id ?? null;
  let requestRow: Record<string, unknown> | null = null;
  if (requestId !== null) {
    requestRow = await loadRow(ctx, requestId);
    assertReleasedToAgent(ctx, requestRow);
    projectId = requestRow.project_id as string;
  }
  const project = await db.prepare('SELECT id, org FROM projects WHERE id = ?').bind(projectId).first<{ id: string; org: string }>();
  if (!project) throw invalid('Cần request_id hoặc project_id hợp lệ.');
  const loggedHours = hours(input.hours, 'hours');
  const at = nowIso();
  const month = input.month && /^\d{4}-\d{2}$/.test(input.month) ? input.month : monthOf(at);
  let amount: number;
  let surcharge = '';
  if (input.amount_vnd !== undefined && input.amount_vnd !== null && input.amount_vnd !== '') {
    amount = Math.round(Number(input.amount_vnd));
    if (!Number.isFinite(amount) || amount < 0) throw invalid('amount_vnd phải là số không âm.');
  } else if ((kind === 'labor' || kind === 'design') && loggedHours !== null) {
    const rates = await ratesFor(ctx, month, project.org);
    // Urgent work is billed at rate × the urgent multiplier (owner 2026-11-29); an explicit amount is never touched.
    const factor = await rateMultiplierFor(ctx.env, requestRow);
    amount = Math.round(loggedHours * (kind === 'design' ? rates.design : rates.labor) * factor);
    if (factor !== 1) surcharge = ` (khẩn cấp ×${factor})`;
  } else {
    throw invalid('Cần amount_vnd, hoặc hours cho loại "labor" và "design".');
  }
  const stmts = [
    db.prepare(
      `INSERT INTO work_logs (request_id, task_id, project_id, month, kind, description, hours, amount_vnd, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    ).bind(requestId, input.task_id ?? null, projectId, month, kind as WorkKind, description, loggedHours, amount, ctx.actor.name, at),
  ];
  if (requestId !== null) {
    stmts.push(
      db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').bind(at, requestId),
      eventStmt(ctx, requestId, 'work_logged', `${description} · ${loggedHours ?? '-'} giờ · ${amount.toLocaleString('vi-VN')} đ${surcharge}`, at),
    );
  }
  const results = await db.batch<WorkLogDto>(stmts);
  if (requestId !== null) {
    notify(
      ctx, requestId, `${ctx.actor.name} ghi nhận chi phí`,
      `${description}\n${loggedHours ?? '-'} giờ · ${amount.toLocaleString('vi-VN')} đ${surcharge}`, { progress: true },
    );
  }
  return results[0]!.results[0]!;
}

export interface CostMonth {
  month: string;
  statement: unknown | null;
  statement_total_vnd: number | null;
  closed: boolean;
  generated_at: string | null;
  work_logs: Array<WorkLogDto & { request_code: string | null; request_title: string | null; project_name: string }>;
  /** Labor and design only: what counts toward the month. */
  logged_total_vnd: number;
  /** AI, cloud and service lines: shown, never added to the total. */
  reference_total_vnd: number;
  /** The month grouped by project with its per-request breakdown; its total is what is billed. */
  model: CostModel;
  /**
   * How much the figures have grown since 00:00 (Vietnam time) of the day being viewed, from the stored baseline
   * (RT-0391). null before the day's first rollup, or when looking at a month that is not the current one.
   */
  since_midnight: { day: string; taken_at: string; logged_vnd: number; reference_vnd: number } | null;
  /** The month's latest 8-hour rollup, with the measured coding-session AI shown beside the logged cost (ADR 0066). */
  latest_run: LatestRun | null;
  /** When the hub last measured the month's cloud itself (RT-0425); null when the lines come from the calculator. */
  cloud_measured_at: string | null;
}

/**
 * The months that have costs. `org` null (the owner and the agent) counts every project, the owner's own organisation's
 * included; a partner passes its own organisation. Invoicing passes billedOrg(env) so an invoice never grows by the
 * owner's own projects (RT-0391).
 */
export async function listCostMonths(ctx: Ctx, org: string | null = billingOrg(ctx)): Promise<string[]> {
  if (!canSeeBilling(ctx)) throw forbidden();
  const { results } = await ctx.env.DB.prepare(
    `SELECT month FROM cost_statements UNION
     SELECT w.month FROM work_logs w JOIN projects p ON p.id = w.project_id WHERE (?1 IS NULL OR p.org = ?1) ORDER BY month DESC`,
  ).bind(org).all<{ month: string }>();
  return results.map((row) => row.month);
}

export async function getCostMonth(
  ctx: Ctx, month: string, org: string | null = billingOrg(ctx), now = Date.now(),
): Promise<CostMonth> {
  if (!canSeeBilling(ctx)) throw forbidden();
  if (!/^\d{4}-\d{2}$/.test(month)) throw invalid('Tháng phải có dạng YYYY-MM.');
  const db = ctx.env.DB;
  const statement = await db.prepare('SELECT * FROM cost_statements WHERE month = ?').bind(month).first<Record<string, unknown>>();
  const { results } = await db.prepare(
    `SELECT w.*, r.title AS request_title, r.type AS request_type, r.priority AS request_priority, r.severity AS request_severity, p.name AS project_name
     FROM work_logs w JOIN projects p ON p.id = w.project_id LEFT JOIN requests r ON r.id = w.request_id
     WHERE w.month = ?1 AND (?2 IS NULL OR p.org = ?2) ORDER BY w.project_id, w.request_id, w.id`,
  ).bind(month, org).all<Record<string, unknown>>();
  const logs = results.map((row) => ({
    ...(row as unknown as WorkLogDto & { request_title: string | null; project_name: string }),
    request_code: row.request_id === null ? null : requestCode(row.request_id as number),
  }));
  const rawPayload = statement ? (JSON.parse(statement.payload as string) as StatementIn) : null;
  const cloud = await monthCloud(ctx.env, month, rawPayload, statement?.closed === 1, org);
  const doneRows = (await db.prepare(
    `SELECT r.id AS request_id, p.name AS project_name, r.title, r.type FROM requests r JOIN projects p ON p.id = r.project_id
      WHERE r.status IN ('delivered', 'accepted') AND substr(COALESCE(NULLIF(r.delivered_at, ''), r.closed_at, r.updated_at), 1, 7) = ?1
        AND (?2 IS NULL OR p.org = ?2)`,
  ).bind(month, org).all<DoneRequest>()).results;
  const live = await withMeasuredAi(ctx.env, rawPayload, month, statement?.closed === 1, org, baselineDay(now));
  const payload = live.statement;
  const modelInput: StatementIn | null = cloud ? { ...(payload ?? { projects: [] }), cloud: cloud.cloud } : payload;
  const loggedTotal = logs.filter((log) => COUNTED_KINDS.includes(log.kind)).reduce((sum, log) => sum + log.amount_vnd, 0);
  const referenceTotal = logs.filter((log) => !COUNTED_KINDS.includes(log.kind)).reduce((sum, log) => sum + log.amount_vnd, 0);
  const day = baselineDay(now);
  // Only the current month has a today to compare with; an older month's figures no longer move within a day.
  const base = day.startsWith(month) ? await costBaseline(ctx.env, day, org) : null;
  return {
    month,
    statement: rawPayload,
    model: buildCostModel(modelInput, logs as unknown as CostLog[], live.byRequest, doneRows),
    cloud_measured_at: cloud?.measured_at ?? null,
    statement_total_vnd: statement ? (statement.total_vnd as number) : null,
    closed: statement?.closed === 1,
    generated_at: (statement?.generated_at as string) ?? null,
    work_logs: logs,
    logged_total_vnd: loggedTotal,
    reference_total_vnd: referenceTotal,
    latest_run: await latestRun(ctx.env, month, org, isStaff(ctx)),
    since_midnight: base === null ? null : {
      day, taken_at: base.taken_at,
      logged_vnd: loggedTotal - base.logged_vnd, reference_vnd: referenceTotal - base.reference_vnd,
    },
  };
}

const vnTime = (iso: string): string =>
  new Date(Date.parse(iso) + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');

/**
 * The month's cloud lines (RT-0425): the hub's own measurement while the month is open, else the statement's. `org` keeps only that organisation's lines; a statement line without one belongs to the project of
 * its label, and shared lines belong to the billed organisation (the calculator bills that organisation alone).
 */
async function monthCloud(
  env: Ctx['env'], month: string, payload: StatementIn | null, closed: boolean, org: string | null,
): Promise<{ cloud: NonNullable<StatementIn['cloud']>; measured_at: string | null } | null> {
  const hub = await hubCloud(env, month);
  const useHub = hub !== null && !closed; // a closed month keeps the figures it was billed with
  if (!useHub && (!payload?.cloud || org === null)) return null;
  let lines: Array<StatementLineIn & { org?: string }> = useHub ? hub.lines : payload!.cloud!.lines;
  if (org !== null) {
    const orgByName = new Map((await env.DB.prepare('SELECT name, org FROM projects').all<{ name: string; org: string }>()).results.map((p) => [p.name, p.org]));
    lines = lines.filter((l) => (l.org ?? orgByName.get(l.project ?? '') ?? billedOrg(env)) === org);
  }
  const source = useHub
    ? `Hub đo trực tiếp từ Fly.io, cập nhật 8 giờ/lần — đo lúc ${vnTime(hub.measured_at)} (giờ Việt Nam)`
    : payload!.cloud!.source ?? '';
  return { cloud: { source, lines }, measured_at: useHub ? hub.measured_at : null };
}

/** Stores a cost statement pushed through the ingest endpoint (the SR Cost Calculator that did so is retired); evidence stays on its own site. */
export async function ingestStatement(env: { DB: D1Database }, raw: unknown): Promise<{ month: string; total_vnd: number }> {
  const body = raw as { month?: unknown; total_vnd?: unknown; generated_at?: unknown; closed?: unknown; projects?: unknown };
  if (typeof body?.month !== 'string' || !/^\d{4}-\d{2}$/.test(body.month)) throw invalid('month (YYYY-MM) is required.');
  if (typeof body.total_vnd !== 'number' || !Array.isArray(body.projects)) throw invalid('total_vnd and projects are required.');
  const payload = JSON.stringify(raw);
  if (payload.length > 900_000) throw invalid('Statement is too large; strip the evidence before pushing.');
  const at = nowIso();
  await env.DB.prepare(
    `INSERT INTO cost_statements (month, payload, total_vnd, closed, generated_at, received_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (month) DO UPDATE SET payload = excluded.payload, total_vnd = excluded.total_vnd,
       closed = excluded.closed, generated_at = excluded.generated_at, received_at = excluded.received_at`,
  ).bind(body.month, payload, Math.round(body.total_vnd), body.closed === true ? 1 : 0,
    typeof body.generated_at === 'string' ? body.generated_at : at, at).run();
  return { month: body.month, total_vnd: Math.round(body.total_vnd) };
}
