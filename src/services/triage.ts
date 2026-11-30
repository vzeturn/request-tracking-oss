import { budgetOff, dailyBudget, recordUsage } from './aiusage';
import type { Triager, TriageBrief, TriageCache, TriageOutcome } from '../ai/triager';
import type { Actor, Env } from '../env';
import {
  PRIORITY_LABELS, TYPE_LABELS,
  PRIORITIES, SEVERITY_LABELS, type Priority, type RequestType, type Severity, type TriageVerdict,
} from '../shared';
import { eventStmt, type Ctx } from './context';
import { chooseKeeper, mergeInto } from './merge';
import type { Send } from './ops';
import { readKnowledge } from './knowledge';
import { composeTriageBrief } from '../ai/triagePrompt';
import { setSetting } from './settings';
import { loadTriageImages } from './triageImages';
import { act } from './workflow';
import { publishLive } from '../live/publish';
import { autoApprove, fastTrack, ownerHeld } from './autoApprove';
import { autoReject, isAppealed } from './aiDecision';

type Row = Record<string, unknown>;

/** Readings per run of the schedule: enough to clear a normal day, small enough to stay inside one invocation. */
const PER_RUN = 2;
/** A request is read again when its content changes, but not forever. */
export const MAX_READINGS = 3;
export const MAX_ATTEMPTS = 3;
/** A reading that has been 'running' this long died with its invocation. */
const STUCK_MS = 10 * 60_000;
const RETRY_AFTER_MS = 30 * 60_000;
export const DEFAULT_MONTHLY_USD = 20;
/** Rounds of questions the pre-review may send before the request goes to the owner as it is (RT-0159). */
export const MAX_ASK_ROUNDS = 2;

/**
 * The pre-review acts for the owner (ADR 0009): its only action is to send the requester the questions a
 * request cannot start without, exactly what the owner's "Yêu cầu bổ sung" does. It never approves or rejects.
 */
const REVIEWER: Actor = { kind: 'owner', id: 'ai:triage', name: 'Trợ lý AI (sơ duyệt)', source: 'web' };

/** Everything the reviewer may know about a request, as plain text. No e-mail addresses, no internal notes. */
export async function buildBrief(env: Env, request: Row): Promise<{ brief: TriageBrief; others: number[]; contentHash: string }> {
  const db = env.DB;
  const id = request.id as number;
  const [knowledge, pictures] = await Promise.all([readKnowledge(env, request.project_id as string), loadTriageImages(env, id)]);
  const [project, others, comments, attachments] = await db.batch<Row>([
    db.prepare('SELECT name, description FROM projects WHERE id = ?').bind(request.project_id),
    db.prepare(
      `SELECT id, type, title, description, status, created_at FROM requests
       WHERE project_id = ? AND id <> ? AND status NOT IN ('rejected', 'cancelled') ORDER BY id DESC LIMIT 30`,
    ).bind(request.project_id, id),
    db.prepare(
      `SELECT author_kind, body FROM comments WHERE request_id = ? AND internal = 0 ORDER BY id DESC LIMIT 10`,
    ).bind(id),
    db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE request_id = ? AND draft = 0').bind(id),
  ]);
  const files = Number(attachments!.results[0]?.n ?? 0);
  const { brief, content } = composeTriageBrief({
    request,
    project: { name: String(project!.results[0]?.name ?? request.project_id), description: String(project!.results[0]?.description ?? '') },
    knowledge,
    others: others!.results,
    comments: comments!.results,
    files,
    seen: pictures.images.length,
  });
  if (pictures.images.length) brief.images = pictures.images;
  return { brief, others: others!.results.map((o) => o.id as number), contentHash: await sha256(content) };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Within this long a cached prefix is still alive (1-hour TTL, renewed by every read). */
const CACHE_WINDOW_MS = 55 * 60_000;

/**
 * When caching pays (RT-0175): a cached prefix costs 2× once and 0.05× per read, so it is written only when a read
 * within the hour is likely: another request waits in the queue now, or a reading ran in the last hour (requests
 * come in bursts, and that reading's cache is still alive). The project block is cached only when the other
 * reading is of the same project; the instructions are shared by every project.
 */
export async function cachePlan(env: Env, request: Row, waiting: Row[], now: number): Promise<TriageCache | undefined> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT r.project_id FROM triage t JOIN requests r ON r.id = t.request_id
     WHERE t.created_at >= ? AND t.request_id <> ? AND t.state IN ('ok', 'refused', 'running')`,
  ).bind(new Date(now - CACHE_WINDOW_MS).toISOString(), request.id).all<{ project_id: string }>();
  const queued = waiting.filter((other) => other.id !== request.id);
  const projects = new Set([...results.map((r) => r.project_id), ...queued.map((o) => o.project_id as string)]);
  if (!projects.size) return undefined;
  return { system: true, project: projects.has(request.project_id as string) };
}

/**
 * The same text was already read (RT-0175): the request was touched (type or priority changed, a note moved it)
 * but nothing the requester wrote changed. The earlier verdict stands for the new version; no new reading is paid.
 */
async function reuseReading(env: Env, request: Row, contentHash: string): Promise<boolean> {
  const previous = await env.DB.prepare(
    `SELECT id FROM triage WHERE request_id = ? AND content_hash = ? AND state = 'ok' AND request_updated_at <> ? ORDER BY id DESC LIMIT 1`,
  ).bind(request.id, contentHash, request.updated_at).first<{ id: number }>();
  if (!previous) return false;
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM triage WHERE request_id = ? AND request_updated_at = ? AND state = 'running'`).bind(request.id, request.updated_at),
    env.DB.prepare('UPDATE triage SET request_updated_at = ? WHERE id = ?').bind(request.updated_at, previous.id),
  ]);
  return true;
}

function questionNote(questions: string[], options: string[], round: number): string {
  return [
    round > 1 ? 'Cảm ơn bạn đã bổ sung. Để bắt đầu được, còn thiếu thêm:' : 'Để bắt đầu được, nhờ bạn bổ sung giúp các điểm sau:',
    ...questions.map((q, i) => `${i + 1}. ${q}`),
    options.length ? 'Bấm chọn một phương án ngay trên trang yêu cầu, hoặc trả lời bằng lời ở khung trả lời.' : 'Trả lời ở khung trả lời trên trang yêu cầu, có thể kèm ảnh.',
    '(Câu hỏi do trợ lý AI sơ duyệt soạn; sau khi bạn trả lời, AI đọc lại rồi chuyển chủ dự án duyệt.)',
  ].join('\n').slice(0, 4900);
}

const cleanList = (items: string[], max: number, length: number): string[] =>
  [...new Set(items.map((item) => item.trim().slice(0, length)).filter(Boolean))].slice(0, max);

const monthStart = (now: number): string => `${new Date(now).toISOString().slice(0, 7)}-01T00:00:00.000Z`;

export async function spentThisMonth(env: Env, now: number): Promise<number> {
  const row = await env.DB.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM triage WHERE created_at >= ?')
    .bind(monthStart(now)).first<{ usd: number }>();
  return row?.usd ?? 0;
}

async function candidates(env: Env, now: number): Promise<Row[]> {
  const retryBefore = new Date(now - RETRY_AFTER_MS).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT r.* FROM requests r
     WHERE r.status = 'submitted'
       AND NOT EXISTS (
         SELECT 1 FROM triage t WHERE t.request_id = r.id AND t.request_updated_at = r.updated_at
           AND NOT (t.state = 'failed' AND t.attempts < ? AND t.created_at < ?))
       AND (SELECT COUNT(*) FROM triage t WHERE t.request_id = r.id AND t.request_updated_at <> r.updated_at) < ?
     ORDER BY CASE r.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, r.id
     LIMIT ?`,
  ).bind(MAX_ATTEMPTS, retryBefore, MAX_READINGS, PER_RUN).all<Row>();
  return results;
}

/** Takes the reading for this invocation alone; false when another one already holds it. */
async function claim(env: Env, request: Row, at: string): Promise<boolean> {
  const result = await env.DB.prepare(
    `INSERT INTO triage (request_id, request_updated_at, state, created_at) VALUES (?, ?, 'running', ?)
     ON CONFLICT(request_id, request_updated_at) DO UPDATE
       SET state = 'running', attempts = triage.attempts + 1, created_at = excluded.created_at, error = ''
       WHERE triage.state = 'failed'`,
  ).bind(request.id, request.updated_at, at).run();
  return (result.meta.changes ?? 0) > 0;
}

async function store(env: Env, request: Row, outcome: TriageOutcome, known: number[], contentHash: string): Promise<TriageVerdict | null> {
  if (outcome.usage) await recordUsage(env, 'triage', outcome.usage, outcome.job);
  const verdict = outcome.verdict && {
    ...outcome.verdict,
    questions: cleanList(outcome.verdict.questions, 4, 500),
    proposed_title: outcome.verdict.proposed_title.trim().slice(0, 200),
    proposed_description: outcome.verdict.proposed_description.trim().slice(0, 3000),
    proposed_criteria: cleanList(outcome.verdict.proposed_criteria, 6, 300),
    // The model may only point at requests it was shown.
    related: outcome.verdict.related.filter((id) => known.includes(id)),
    duplicate_of: outcome.verdict.duplicate_of !== null && known.includes(outcome.verdict.duplicate_of) ? outcome.verdict.duplicate_of : null,
    compliance_note: outcome.verdict.compliance === 'ok' ? '' : outcome.verdict.compliance_note.trim(),
    estimate_hours: Math.max(0, Math.round(outcome.verdict.estimate_hours * 10) / 10),
  };
  if (verdict) {
    // One-tap answers only make sense for a single question with a few distinct answers (same rule as setWaiting).
    const answers = cleanList(verdict.quick_answers, 4, 80);
    verdict.quick_answers = verdict.questions.length === 1 && answers.length >= 2 ? answers : [];
  }
  await env.DB.prepare(
    `UPDATE triage SET state = ?, model = ?, summary = ?, completeness = ?, questions = ?, suggested_type = ?,
       suggested_priority = ?, suggested_severity = ?, tier = ?, estimate_hours = ?, related = ?, risks = ?, recommendation = ?, reason = ?,
       duplicate_of = ?, covers_more = ?, compliance = ?, compliance_note = ?, quick_answers = ?, proposed_title = ?,
       proposed_description = ?, proposed_criteria = ?, handling = ?, owner_only = ?, owner_only_reason = ?, reject_ground = ?, alternative = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, content_hash = ?
     WHERE request_id = ? AND request_updated_at = ?`,
  ).bind(
    verdict ? 'ok' : 'refused', outcome.model, verdict?.summary ?? '', verdict?.completeness ?? '',
    JSON.stringify(verdict?.questions ?? []), verdict?.suggested_type ?? '', verdict?.suggested_priority ?? '',
    verdict?.suggested_severity ?? '', verdict?.tier ?? '', verdict?.estimate_hours ?? null, JSON.stringify(verdict?.related ?? []), verdict?.risks ?? '',
    verdict?.recommendation ?? '', verdict?.reason ?? '', verdict?.duplicate_of ?? null, verdict?.covers_more ? 1 : 0,
    verdict?.compliance ?? '', verdict?.compliance_note ?? '', JSON.stringify(verdict?.quick_answers ?? []), verdict?.proposed_title ?? '',
    verdict?.proposed_description ?? '', JSON.stringify(verdict?.proposed_criteria ?? []), verdict?.handling === 'ops' ? 'ops' : 'code',
    typeof verdict?.owner_only === 'boolean' ? (verdict.owner_only ? 1 : 0) : null, verdict?.owner_only_reason?.trim().slice(0, 200) ?? '',
    verdict?.recommendation === 'reject' ? verdict.reject_ground ?? 'none' : '', verdict?.recommendation === 'reject' ? verdict.alternative?.trim().slice(0, 600) ?? '' : '',
    outcome.inputTokens, outcome.outputTokens, outcome.costUsd, contentHash,
    request.id, request.updated_at,
  ).run();
  return verdict;
}

/**
 * Sends the questions to the requester when the request cannot start without them, at most MAX_ASK_ROUNDS times: after
 * that it goes to the owner as it is, so a request is never stuck in a loop of questions. A single question may carry
 * one-tap answers, kept on the request until it is answered.
 */
async function askRequester(env: Env, request: Row, verdict: TriageVerdict, pending: Promise<unknown>[]): Promise<boolean> {
  if (env.TRIAGE_AUTO_ASK === '0' || verdict.completeness !== 'blocked' || !verdict.questions.length) return false;
  // A request for access is filed by the hub's AI itself: nobody would answer, so the owner reads the questions instead.
  if (request.origin === 'ai_grant' || request.origin === 'ai_upgrade' || request.origin === 'session-log') return false;
  const id = request.id as number;
  const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM triage WHERE request_id = ? AND asked = 1').bind(id).first<{ n: number }>();
  const round = Number(before?.n ?? 0) + 1;
  if (round > MAX_ASK_ROUNDS) return false;
  const ctx: Ctx = { env, actor: REVIEWER, defer: (work) => { pending.push(work); } };
  await act(ctx, id, 'request_info', { note: questionNote(verdict.questions, verdict.quick_answers, round) });
  await env.DB.batch([
    env.DB.prepare('UPDATE triage SET asked = 1 WHERE request_id = ? AND request_updated_at = ?').bind(id, request.updated_at),
    ...(verdict.quick_answers.length
      ? [env.DB.prepare("UPDATE requests SET waiting_options = ? WHERE id = ? AND status = 'needs_info'").bind(JSON.stringify(verdict.quick_answers), id)]
      : []),
  ]);
  return true;
}

/**
 * Applies the reading's classification to the request (ADR 0017): type, priority, severity of a bug, and the estimate
 * when none is set. `updated_at` is left alone so the change does not count as an edit and trigger another reading;
 * the guard on it skips the write when the requester edited the request meanwhile. Returns what changed, '' if nothing.
 */
export async function applyVerdict(env: Env, request: Row, verdict: TriageVerdict): Promise<string> {
  const type = verdict.suggested_type;
  // A request for access or a capability upgrade (ADR 0122) keeps the priority it was filed with when the reading would lower it (ADR 0036).
  const priority = (request.origin === 'ai_grant' || request.origin === 'ai_upgrade') && PRIORITIES.indexOf(verdict.suggested_priority) < PRIORITIES.indexOf(request.priority as Priority)
    ? request.priority as Priority : verdict.suggested_priority;
  const severity: Severity | null = type === 'bug'
    ? (verdict.suggested_severity !== 'none' ? verdict.suggested_severity : ((request.severity as Severity | null) ?? 'major'))
    : null;
  const changes: string[] = [];
  if (type !== request.type) changes.push(`Loại: ${TYPE_LABELS[request.type as RequestType] ?? request.type} → ${TYPE_LABELS[type]}`);
  if (priority !== request.priority) {
    changes.push(`Ưu tiên: ${PRIORITY_LABELS[request.priority as Priority] ?? request.priority} → ${PRIORITY_LABELS[priority]}`);
  }
  if (severity !== ((request.severity as string | null) ?? null)) {
    const label = (value: unknown): string => (value ? SEVERITY_LABELS[value as Severity] ?? String(value) : 'không');
    changes.push(`Mức nghiêm trọng: ${label(request.severity)} → ${label(severity)}`);
  }
  const estimate = request.estimate_hours == null && verdict.estimate_hours > 0 ? verdict.estimate_hours : null;
  if (estimate !== null) changes.push(`Ước tính: ${estimate} giờ`);
  if (!changes.length) return '';
  const detail = changes.join('; ');
  const db = env.DB;
  const ctx: Ctx = { env, actor: REVIEWER, defer: () => undefined };
  const at = new Date().toISOString();
  const update = await db.prepare(
    `UPDATE requests SET type = ?, priority = ?, severity = ?, estimate_hours = COALESCE(estimate_hours, ?)
     WHERE id = ? AND updated_at = ? AND status IN ('submitted', 'needs_info', 'approved')`,
  ).bind(type, priority, severity, estimate, request.id, request.updated_at).run();
  // The requester edited it (or it moved on) while the model was reading: the next reading decides instead.
  if ((update.meta.changes ?? 0) === 0) return '';
  await db.batch([
    eventStmt(ctx, request.id as number, 'ai_classified', detail, at),
    db.prepare('UPDATE triage SET applied = ? WHERE request_id = ? AND request_updated_at = ?').bind(detail, request.id, request.updated_at),
  ]);
  console.info(JSON.stringify({ event: 'triage_applied', request: request.id, detail }));
  return detail;
}

/** Folds duplicates together for the owner (ADR 0020); the merge is reversible only by hand, so it stays narrow. */
const MERGER: Actor = { kind: 'owner', id: 'ai:merge', name: 'Trợ lý AI (gộp trùng)', source: 'web' };

/**
 * When the reading found the request asks for the same thing as another open one, keeps the one that covers more
 * problems (work under way is never folded away) and merges the other into it. Returns the id that was dropped.
 */
export async function autoMerge(env: Env, request: Row, verdict: TriageVerdict, pending: Promise<unknown>[]): Promise<number | null> {
  if (env.TRIAGE_AUTO_MERGE === '0' || verdict.duplicate_of === null) return null;
  const db = env.DB;
  const [mine, other] = await Promise.all([
    db.prepare('SELECT * FROM requests WHERE id = ?').bind(request.id).first<Row>(),
    db.prepare('SELECT * FROM requests WHERE id = ? AND project_id = ?').bind(verdict.duplicate_of, request.project_id).first<Row>(),
  ]);
  if (!mine || !other) return null;
  const choice = chooseKeeper(mine, other, verdict.covers_more);
  if (!choice) return null;
  const ctx: Ctx = { env, actor: MERGER, defer: (work) => { pending.push(work); } };
  const reason = `AI sơ duyệt nhận thấy hai yêu cầu cùng nội dung. ${verdict.summary}`.slice(0, 1000);
  try {
    await mergeInto(ctx, choice.drop.id as number, choice.keep.id as number, reason);
  } catch (error) {
    // Somebody moved one of them meanwhile: leave both for the owner.
    console.warn(JSON.stringify({ event: 'auto_merge_skipped', request: request.id, other: other.id, error: String(error) }));
    return null;
  }
  return choice.drop.id as number;
}

/**
 * A first reading that calls for the stronger model (ADR 0035, narrowed by ADR 0056): a hard request or a compliance
 * doubt. Urgency or severity alone no longer escalates, and requests the hub files itself (`system:*`: AI proposals,
 * alerts, infrastructure and invoice checks) are read once on the cheap model, since they follow fixed templates.
 */
export function needsEscalation(verdict: TriageVerdict, requester = ''): boolean {
  if (requester.startsWith('system:')) return false;
  return verdict.tier === 'hard' || verdict.compliance !== 'ok';
}

/**
 * Reads on the cheap model; a complex request is read again on the stronger one while the day's budget allows. The
 * first reading's usage is recorded here, the returned outcome carries both costs so the monthly cap sees them.
 */
async function readWith(env: Env, now: number, triager: Triager, escalate: Triager | null, input: TriageBrief, id: number, requester: string): Promise<TriageOutcome> {
  const first = await triager(input);
  if (!escalate || !first.verdict || !needsEscalation(first.verdict, requester)) return first;
  if (!(await dailyBudget(env, 'triage', now)).ok) return first;
  if (first.usage) await recordUsage(env, 'triage', first.usage, first.job);
  const second = await escalate(input);
  console.info(JSON.stringify({ event: 'triage_escalated', request: id, from: first.model, to: second.model }));
  return {
    ...second,
    verdict: second.verdict ?? first.verdict,
    inputTokens: first.inputTokens + second.inputTokens,
    outputTokens: first.outputTokens + second.outputTokens,
    costUsd: first.costUsd + second.costUsd,
  };
}

export interface TriageRun { read: number; reused: number; asked: number; failed: number; fast: number; auto: number; rejected: number; merged: number; skipped: '' | 'no_key' | 'budget' }

/**
 * Reads the requests that wait for the owner's decision and leaves an assessment on each: what it is really
 * asking, whether it can start, how hard it is, what it duplicates, and a recommendation. Advice only; the
 * decision stays with the owner. Spending stops for the month at TRIAGE_MONTHLY_USD.
 */
export async function runTriage(env: Env, now: number, triager: Triager | null, send: Send, escalate: Triager | null = null): Promise<TriageRun> {
  const run: TriageRun = { read: 0, reused: 0, asked: 0, failed: 0, fast: 0, auto: 0, rejected: 0, merged: 0, skipped: '' };
  const at = new Date(now).toISOString();
  await env.DB.prepare(`UPDATE triage SET state = 'failed', error = 'no answer before the invocation ended' WHERE state = 'running' AND created_at < ?`)
    .bind(new Date(now - STUCK_MS).toISOString()).run();
  const waiting = await candidates(env, now);
  if (!waiting.length) return run;
  if (!triager) {
    console.info(JSON.stringify({ event: 'triage_skipped', reason: 'no_key', waiting: waiting.length }));
    return { ...run, skipped: 'no_key' };
  }
  const cap = budgetOff(env)
    ? Number.POSITIVE_INFINITY
    : Number(env.TRIAGE_MONTHLY_USD) > 0 ? Number(env.TRIAGE_MONTHLY_USD) : DEFAULT_MONTHLY_USD;
  const pending: Promise<unknown>[] = [];
  for (const request of waiting) {
    const spent = await spentThisMonth(env, now);
    if (spent >= cap) {
      console.info(JSON.stringify({ event: 'triage_skipped', reason: 'budget', spent, cap }));
      if (await setSetting(env, 'triage_cap_month', at.slice(0, 7), at)) {
        await send(`AI sơ duyệt đã dùng hết hạn mức tháng này (${spent.toFixed(2)}/${cap} USD) nên tạm nghỉ đến đầu tháng sau. Yêu cầu mới vẫn vào bình thường, chỉ không kèm nhận xét của AI.`, false);
      }
      run.skipped = 'budget';
      break;
    }
    const today = await dailyBudget(env, 'triage', now);
    if (!today.ok) {
      console.info(JSON.stringify({ event: 'triage_skipped', reason: 'daily_budget', spent: today.spent, cap: today.limit }));
      run.skipped = 'budget';
      break;
    }
    if (!(await claim(env, request, at))) continue;
    const id = request.id as number;
    try {
      const { brief, others, contentHash } = await buildBrief(env, request);
      if (await reuseReading(env, request, contentHash)) {
        run.reused += 1;
        console.info(JSON.stringify({ event: 'triage_reused', request: id }));
        continue;
      }
      const input = { ...brief, cache: await cachePlan(env, request, waiting, now) };
      const outcome = await readWith(env, now, triager, escalate, input, id, String(request.requester_email ?? ''));
      const verdict = await store(env, request, outcome, others, contentHash);
      run.read += 1;
      console.info(JSON.stringify({ event: 'triage_done', request: id, model: outcome.model, state: verdict ? 'ok' : 'refused', input_tokens: outcome.inputTokens, cache_read: outcome.cacheReadTokens ?? 0, cache_write: outcome.cacheWriteTokens ?? 0, output_tokens: outcome.outputTokens, cost_usd: outcome.costUsd }));
      if (!verdict) continue;
      if (env.TRIAGE_AUTO_APPLY !== '0') await applyVerdict(env, request, verdict);
      // Held for the owner (RT-0581): the reading is advice only, nothing below may act on the request.
      const held = ownerHeld(request);
      const dropped = held ? null : await autoMerge(env, request, verdict, pending);
      if (dropped !== null) run.merged += 1;
      if (dropped === id) continue;
      // Sent back to the owner after the AI turned it down (RT-0234): advice only, the owner decides.
      const appealed = await isAppealed(env, id);
      if (!appealed && !held && await askRequester(env, request, verdict, pending)) {
        run.asked += 1;
        continue;
      }
      const fast = !appealed && !held && await fastTrack(env, request, verdict, pending);
      // Routine work the project lets the AI approve (ADR 0028); an emergency already went through above.
      const decision = fast ? null : await autoApprove(env, request, verdict, pending);
      // A sure "no" with a ground and an alternative is turned down for the owner (RT-0234, ADR 0041).
      const rejected = !fast && !decision?.approve && !appealed && !held && await autoReject(env, request, verdict, pending);
      run.fast += fast ? 1 : 0;
      run.auto += decision?.approve ? 1 : 0;
      run.rejected += rejected ? 1 : 0;
      if (verdict.compliance !== 'ok') console.warn(JSON.stringify({ event: 'triage_compliance', request: id, compliance: verdict.compliance }));
      // The pre-review card, its classification and any decision above show on open pages (RT-0366).
      pending.push(publishLive(env, id, REVIEWER, false));
    } catch (error) {
      run.failed += 1;
      console.error(JSON.stringify({ event: 'triage_failed', request: id, error: String(error), stack: error instanceof Error ? error.stack : undefined }));
      await env.DB.prepare(`UPDATE triage SET state = 'failed', error = ? WHERE request_id = ? AND request_updated_at = ? AND state = 'running'`)
        .bind(String(error).slice(0, 500), id, request.updated_at).run();
    }
  }
  await Promise.allSettled(pending);
  return run;
}
