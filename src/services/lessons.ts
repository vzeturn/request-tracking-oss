import type { BatchClient } from '../ai/batch';
import type { ModelAnswer } from '../ai/healthCheck';
import {
  draftLesson, LESSON_TARGETS, lessonRequest, normalisePattern, readLesson, type LessonInput, type LessonOut, type LessonTarget,
} from '../ai/lessons';
import type { OpsClient } from '../ai/opsAgent';
import { batchEnabled, submitBatch, type BatchHandler, type JobItem } from './aiBatch';
import type { Env } from '../env';
import { requestCode } from '../shared';
import { ACCEPTOR, fileProposal } from './aiLoop';
import { dailyBudget, recordUsage } from './aiusage';
import { getSetting, setSetting } from './settings';

/**
 * Lesson book (RT-0507, ADR 0074). Every cron run reads the events after a cursor: a reopen (by a person, or the AI
 * acceptance check sending a delivery back) and a health-check stall fix. Each becomes one lesson with at most one
 * cheap model call; a health fix whose wording was already learned reuses that lesson without a call. When one pattern
 * of a project has hit REPEAT_THRESHOLD distinct requests, the hub files one fix request for it.
 */

export const CURSOR_KEY = 'lessons_cursor';
/** Events handled per cron run; the rest wait for the next run (5 minutes later). */
const EVENTS_PER_RUN = 20;
/** Model calls per Vietnam day: keeps the weekly cost far below 1 USD even on a bad day. */
export const CALLS_PER_DAY = 100;
const REPEAT_THRESHOLD = 3;
/** First run: learn from the last three days instead of the whole history. */
const BACKFILL_MS = 3 * 86_400_000;
/** Lessons handed to the next session's brief (get_request, cloud brief). */
const BRIEF_LESSONS = 5;
/** Patterns of the hub's own rules, briefs and checks are counted across every project, under the hub. */
const HUB = 'request-tracking';

export type LessonSource = 'reopen' | 'sendback' | 'health_fix';

interface LessonRow {
  id: number; event_id: number; request_id: number; project_id: string; source: LessonSource; pattern: string; title: string;
  cause: string; rule: string; target: LessonTarget; model: string; cost_usd: number; created_at: string;
}

interface PatternRow {
  project_id: string; pattern: string; hits: number; fix_request_id: number | null; first_at: string; last_at: string;
}

interface EventRow {
  id: number; request_id: number; actor: string; kind: string; detail: string; created_at: string;
  project_id: string; title: string; type: string;
}

/** `batched`: calls of this run sent as a Message Batch (RT-1689); their lessons are stored when the batch ends. */
export interface LessonsReport { events: number; lessons: number; calls: number; batched: number; reused: number; skipped: number; filed: number[] }

const vnDay = (now: number): string => new Date(now + 7 * 3600_000).toISOString().slice(0, 10);
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function sourceOf(event: Pick<EventRow, 'kind' | 'actor'>): LessonSource | null {
  if (event.kind === 'health_fix') return 'health_fix';
  if (event.kind === 'action:reopen') return event.actor === ACCEPTOR.name ? 'sendback' : 'reopen';
  return null;
}

async function startCursor(env: Env, now: number): Promise<number> {
  const raw = await getSetting(env, CURSOR_KEY);
  if (raw && Number.isFinite(Number(raw))) return Number(raw);
  const row = await env.DB.prepare('SELECT MIN(id) AS id FROM events WHERE created_at >= ?')
    .bind(new Date(now - BACKFILL_MS).toISOString()).first<{ id: number | null }>();
  return row?.id ? row.id - 1 : (await env.DB.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events').first<{ id: number }>())?.id ?? 0;
}

/** The note a reopen carried: the request's latest comment written at that moment. */
async function reopenNote(env: Env, event: EventRow): Promise<string> {
  const row = await env.DB.prepare(
    'SELECT body FROM comments WHERE request_id = ? AND created_at <= ? ORDER BY id DESC LIMIT 1',
  ).bind(event.request_id, event.created_at).first<{ body: string }>();
  return row?.body ?? '';
}

/** Every known pattern of the hub and of the project, so the same cause gets the same slug whichever project it hits. */
async function knownPatterns(env: Env, projectId: string): Promise<{ pattern: string; title: string; hits: number }[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.pattern, p.hits, (SELECT l.title FROM lessons l WHERE l.pattern = p.pattern ORDER BY l.id DESC LIMIT 1) AS title
     FROM lesson_patterns p WHERE p.project_id IN (?, ?) AND p.pattern <> 'unclassified' ORDER BY p.hits DESC, p.last_at DESC LIMIT 30`,
  ).bind(HUB, projectId).all<{ pattern: string; hits: number; title: string | null }>();
  return results.map((r) => ({ pattern: r.pattern, hits: r.hits, title: r.title ?? '' }));
}

/** A health fix with the very same wording already learned: its lesson is reused, no call. */
async function learnedFix(env: Env, detail: string): Promise<LessonRow | null> {
  return env.DB.prepare(
    `SELECT l.* FROM lessons l JOIN events e ON e.id = l.event_id WHERE l.source = 'health_fix' AND e.detail = ? ORDER BY l.id DESC LIMIT 1`,
  ).bind(detail).first<LessonRow>();
}

/** Stores the lesson and counts its pattern once per request. Returns the pattern row after the update. */
async function store(env: Env, event: Pick<EventRow, 'id' | 'request_id' | 'project_id'>, source: LessonSource, out: LessonOut, model: string, cost: number, at: string): Promise<PatternRow | null> {
  const pattern = normalisePattern(out.pattern) || 'unclassified';
  const target: LessonTarget = LESSON_TARGETS.includes(out.target) ? out.target : 'rule';
  // A health fix teaches the hub, whatever project the stuck request belongs to.
  const projectId = source === 'health_fix' ? HUB : event.project_id;
  // A code pattern is the project's; a rule, brief or check pattern is the hub's, counted across projects.
  const scope = target === 'code' ? projectId : HUB;
  const already = await env.DB.prepare('SELECT 1 AS x FROM lessons WHERE pattern = ? AND request_id = ? LIMIT 1')
    .bind(pattern, event.request_id).first();
  const inserted = await env.DB.prepare(
    `INSERT INTO lessons (event_id, request_id, project_id, source, pattern, title, cause, rule, target, model, cost_usd, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING`,
  ).bind(event.id, event.request_id, projectId, source, pattern, clip(out.title.trim() || pattern, 100), clip(out.cause.trim(), 600),
    clip(out.rule.trim(), 300), target, model, cost, at).run();
  if ((inserted.meta.changes ?? 0) === 0) return null;
  await env.DB.prepare(
    `INSERT INTO lesson_patterns (project_id, pattern, hits, first_at, last_at) VALUES (?1, ?2, ?3, ?4, ?4)
     ON CONFLICT(project_id, pattern) DO UPDATE SET hits = hits + ?3, last_at = ?4`,
  ).bind(scope, pattern, already ? 0 : 1, at).run();
  return env.DB.prepare('SELECT * FROM lesson_patterns WHERE project_id = ? AND pattern = ?').bind(scope, pattern).first<PatternRow>();
}

/** At the threshold, one fix request per pattern: on the project for a code fix, on the hub for rules, briefs, checks. */
async function fileFix(env: Env, row: PatternRow, at: string): Promise<number | null> {
  if (row.hits < REPEAT_THRESHOLD || row.fix_request_id !== null) return null;
  const hub = row.project_id === HUB;
  const { results } = await env.DB.prepare(
    `SELECT l.request_id, l.project_id, l.title, l.cause, l.rule, l.target, l.source FROM lessons l
     WHERE l.pattern = ? AND ${hub ? "l.target <> 'code'" : "l.target = 'code' AND l.project_id = ?"} ORDER BY l.id DESC LIMIT 8`,
  ).bind(...(hub ? [row.pattern] : [row.pattern, row.project_id]))
    .all<Pick<LessonRow, 'request_id' | 'project_id' | 'title' | 'cause' | 'rule' | 'target' | 'source'>>();
  const latest = results[0];
  if (!latest) return null;
  const where = { rule: 'quy tắc làm việc của phiên AI', brief: 'brief giao việc', health_check: 'hub tự kiểm tra / điều phối', code: 'mã sản phẩm' }[latest.target];
  const evidence = results.map((l) => `- ${requestCode(l.request_id)} (${l.project_id}, ${l.source}): ${l.cause}`).join('\n');
  const filed = await fileProposal(env, {
    project_id: row.project_id,
    title: clip(`Sửa ${where}: ${latest.title}`, 150),
    description: [
      `Mẫu lỗi \`${row.pattern}\` đã lặp ở ${row.hits} yêu cầu ${hub ? 'của các dự án' : `của dự án ${row.project_id}`} (sổ bài học, RT-0507).`,
      `**Luật đề xuất:** ${latest.rule}`,
      `**Nơi sửa:** ${where}.`,
      `**Bằng chứng:**\n${evidence}`,
    ].join('\n\n'),
    business_reason: 'Cùng một lỗi làm lại nhiều lần tốn công và làm chậm bàn giao; sửa tận gốc để không lặp.',
    acceptance_criteria: `Luật/brief/kiểm tra đã được sửa theo luật đề xuất\nKhông có thêm bài học mẫu ${row.pattern} trong 2 tuần sau khi sửa`,
    owner_provides: '', priority: 'normal', grant: true,
    footer: '_Yêu cầu sửa do sổ bài học của hub tự lập khi một mẫu lỗi lặp 3 lần (RT-0507): pre-review tự duyệt nếu không có thao tác nguy hiểm, làm theo best practice._',
  });
  const id = filed.id ?? filed.duplicateOf;
  if (id === null) return null;
  await env.DB.prepare('UPDATE lesson_patterns SET fix_request_id = ? WHERE project_id = ? AND pattern = ? AND fix_request_id IS NULL')
    .bind(id, row.project_id, row.pattern).run();
  console.info(JSON.stringify({ event: 'lesson_fix_filed', project: row.project_id, pattern: row.pattern, request: id, at }));
  return filed.id;
}

interface QueuedLesson { event: EventRow; source: LessonSource; input: LessonInput }
/** What a batched lesson needs when its answer comes back (stored in ai_batches.payload). */
interface BatchedLesson { event: Pick<EventRow, 'id' | 'request_id' | 'project_id'>; source: LessonSource }

async function lessonInput(env: Env, event: EventRow, source: LessonSource): Promise<LessonInput> {
  return {
    source, project: event.project_id, code: requestCode(event.request_id), title: event.title, type: event.type,
    reason: source === 'health_fix' ? event.detail : await reopenNote(env, event),
    known: await knownPatterns(env, source === 'health_fix' ? HUB : event.project_id),
  };
}

/** An unreadable answer is not retried: the cap is one call per event. */
const orUnclassified = (answer: ModelAnswer<LessonOut>): LessonOut =>
  answer.value ?? { pattern: 'unclassified', title: 'Chưa phân loại được', cause: `Model không trả lời được (${answer.stop}).`, rule: '', target: 'rule' };

/** Stores the lesson and files its fix at the threshold. */
async function finish(
  env: Env, event: Pick<EventRow, 'id' | 'request_id' | 'project_id'>, source: LessonSource, out: LessonOut, model: string, cost: number,
  at: string, report: Pick<LessonsReport, 'lessons' | 'filed'>,
): Promise<void> {
  const pattern = await store(env, event, source, out, model, cost, at);
  if (!pattern) return;
  report.lessons += 1;
  if (pattern.pattern === 'unclassified') return;
  const filed = await fileFix(env, pattern, at);
  if (filed !== null) report.filed.push(filed);
}

/** One synchronous call, recorded at the full price. */
async function learnNow(env: Env, client: OpsClient, event: EventRow, source: LessonSource, input: LessonInput, at: string, report: LessonsReport): Promise<void> {
  const answer = await draftLesson(client, env, input);
  if (answer.usage) await recordUsage(env, 'lesson', answer.usage);
  await finish(env, event, source, orUnclassified(answer), answer.model, answer.usage?.costUsd ?? 0, at, report);
}

/**
 * Batch handler of the lesson book (RT-1689): the answer (its usage already recorded at the batch price by
 * pollBatches) becomes the lesson, exactly as a synchronous answer would; a failed item is stored as unclassified.
 */
export const finishBatchedLesson: BatchHandler = async (env, done, at) => {
  const { event, source } = done.context as BatchedLesson;
  const response = done.outcome.response;
  const answer: ModelAnswer<LessonOut> = response
    ? readLesson(done.model, response, done.usage)
    : { value: null, usage: null, model: done.model, stop: done.outcome.type };
  const report = { lessons: 0, filed: [] as number[] };
  await finish(env, event, source, orUnclassified(answer), done.model, done.usage?.costUsd ?? 0, at, report);
  if (report.lessons) console.info(JSON.stringify({ event: 'lessons_batch_item', request: requestCode(event.request_id), filed: report.filed }));
};

/** Cron entry: every run, the new rework events after the cursor. */
export async function runLessons(env: Env, now: number, client: OpsClient | null, batch: BatchClient | null = null): Promise<LessonsReport> {
  const report: LessonsReport = { events: 0, lessons: 0, calls: 0, batched: 0, reused: 0, skipped: 0, filed: [] };
  const at = new Date(now).toISOString();
  const cursor = await startCursor(env, now);
  const { results } = await env.DB.prepare(
    `SELECT e.id, e.request_id, e.actor, e.kind, e.detail, e.created_at, r.project_id, r.title, r.type
     FROM events e JOIN requests r ON r.id = e.request_id
     WHERE e.id > ? AND e.kind IN ('action:reopen', 'health_fix') ORDER BY e.id LIMIT ?`,
  ).bind(cursor, EVENTS_PER_RUN).all<EventRow>();
  const day = vnDay(now);
  const state = JSON.parse((await getSetting(env, 'lessons_calls')) || '{}') as { day?: string; n?: number };
  let used = state.day === day ? state.n ?? 0 : 0;
  let last = cursor;
  // RT-1689: with the batch path on, the calls of this run go out as one Message Batch at half the price; the cron
  // hands the answers to finishBatchedLesson when the batch ends (minutes, at most 24 hours).
  const queued: QueuedLesson[] | null = batch && client && (await batchEnabled(env, 'lesson')) ? [] : null;
  for (const [index, event] of results.entries()) {
    const source = sourceOf(event);
    if (!source) { last = event.id; continue; }
    report.events += 1;
    let out: LessonOut | null = null;
    if (source === 'health_fix') {
      const learned = await learnedFix(env, event.detail);
      if (learned) {
        out = { pattern: learned.pattern, title: learned.title, cause: learned.cause, rule: learned.rule, target: learned.target };
        report.reused += 1;
      }
    }
    if (out) {
      await finish(env, event, source, out, '', 0, at, report);
      last = event.id;
      continue;
    }
    // No key, the daily cap or the hub budget: stop here and keep the event for a later run.
    if (!client || used >= CALLS_PER_DAY || !(await dailyBudget(env, 'lesson', now)).ok) { report.skipped = results.length - index; report.events -= 1; break; }
    const input = await lessonInput(env, event, source);
    used += 1;
    report.calls += 1;
    if (queued) queued.push({ event, source, input });
    else await learnNow(env, client, event, source, input, at, report);
    last = event.id;
  }
  if (queued?.length && batch && client) {
    try {
      await submitBatch(env, batch, 'lesson', queued.map((q): JobItem<BatchedLesson> => ({
        customId: `lesson-${q.event.id}`, ...lessonRequest(env, q.input),
        context: { event: { id: q.event.id, request_id: q.event.request_id, project_id: q.event.project_id }, source: q.source },
      })), at);
      report.batched = queued.length;
    } catch (error) {
      // The batch API refused: the same calls go out one by one now, so no event is lost or delayed.
      console.error(JSON.stringify({ event: 'lessons_batch_submit_failed', items: queued.length, error: String(error) }));
      for (const q of queued) await learnNow(env, client, q.event, q.source, q.input, at, report);
    }
  }
  if (last !== cursor) await setSetting(env, CURSOR_KEY, String(last), at);
  if (report.calls) await setSetting(env, 'lessons_calls', JSON.stringify({ day, n: used }), at);
  if (report.events) console.info(JSON.stringify({ event: 'lessons_run', ...report }));
  return report;
}

/** The lessons the next session of a project reads: the most repeated patterns first, one line each. */
export async function briefLessons(env: Env, projectId: string): Promise<{ pattern: string; hits: number; rule: string }[]> {
  const { results } = await env.DB.prepare(
    `SELECT l.pattern, COUNT(DISTINCT l.request_id) AS hits,
       (SELECT x.rule FROM lessons x WHERE x.project_id = l.project_id AND x.pattern = l.pattern AND x.rule <> '' ORDER BY x.id DESC LIMIT 1) AS rule
     FROM lessons l WHERE l.project_id = ? AND l.pattern <> 'unclassified' GROUP BY l.pattern ORDER BY hits DESC, MAX(l.id) DESC LIMIT ?`,
  ).bind(projectId, BRIEF_LESSONS).all<{ pattern: string; hits: number; rule: string | null }>();
  return results.filter((r) => r.rule).map((r) => ({ pattern: r.pattern, hits: r.hits, rule: r.rule ?? '' }));
}

/** Brief text block, '' when the project has no lesson yet. */
export function lessonsText(lessons: { pattern: string; hits: number; rule: string }[]): string {
  if (lessons.length === 0) return '';
  return `Bài học từ các lần làm lại của dự án (RT-0507), tránh lặp lại:\n${lessons.map((l) => `- [${l.pattern}, ${l.hits} lần] ${l.rule}`).join('\n')}`;
}

export interface LessonBook {
  patterns: (PatternRow & { title: string; rule: string })[];
  lessons: (LessonRow & { code: string })[];
  week_cost_usd: number;
}

/** The project page's lesson book (owner only, checked by the route). */
export async function lessonBook(env: Env, projectId: string, now = Date.now()): Promise<LessonBook> {
  const filter = projectId ? 'WHERE p.pattern IN (SELECT pattern FROM lessons WHERE project_id = ?)' : '';
  const binds = projectId ? [projectId] : [];
  const patterns = (await env.DB.prepare(
    `SELECT p.*, COALESCE((SELECT l.title FROM lessons l WHERE l.pattern = p.pattern ORDER BY l.id DESC LIMIT 1), '') AS title,
       COALESCE((SELECT l.rule FROM lessons l WHERE l.pattern = p.pattern AND l.rule <> '' ORDER BY l.id DESC LIMIT 1), '') AS rule
     FROM lesson_patterns p ${filter} ORDER BY p.hits DESC, p.last_at DESC LIMIT 50`,
  ).bind(...binds).all<PatternRow & { title: string; rule: string }>()).results;
  const lessons = (await env.DB.prepare(
    `SELECT * FROM lessons ${projectId ? 'WHERE project_id = ?' : ''} ORDER BY id DESC LIMIT 50`,
  ).bind(...binds).all<LessonRow>()).results.map((l) => ({ ...l, code: requestCode(l.request_id) }));
  const week = await env.DB.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM ai_usage WHERE kind = 'lesson' AND created_at >= ?")
    .bind(new Date(now - 7 * 86_400_000).toISOString()).first<{ usd: number }>();
  return { patterns, lessons, week_cost_usd: week?.usd ?? 0 };
}
