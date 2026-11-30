import type { Env } from '../env';
import { DIMENSIONS, rubricText } from '../platform/rubric';
import { knowledgeDigest, staleKnowledge } from '../platform/designKnowledge';
import { readGrowthConfig } from './demoGrowthConfig';
import { readKnowledge } from './knowledge';
import { getSetting, setSetting } from './settings';

/**
 * Platform self-assessment (RT-0182, ADR 0031): what the weekly self-improvement loop reads about the hub itself (the
 * repository snapshot the watcher keeps, usage numbers of the request flow) and what it keeps between weeks (the
 * scored assessment and the lessons it learned). Text only, no secrets.
 */

export const PLATFORM_PROJECT = 'request-tracking';
export const ASSESSMENT_PREFIX = 'platform_assessment:';
export const LESSONS_SETTING = 'platform_lessons';
const SNAPSHOT_MAX = 12_000;
const LESSONS_MAX = 30;
const DAY_MS = 86_400_000;

export interface DimensionScore { dimension: string; score: number; evidence: string; gap: string }
export interface Lesson { area: string; lesson: string; source: string; week: string }
export interface Assessment { week: string; scores: DimensionScore[]; average: number | null }

type Row = Record<string, unknown>;
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
const hours = (v: unknown): string => (v === null || v === undefined ? '—' : `${num(v).toFixed(1)} giờ`);

/** Keeps known dimensions only, clamps scores to 0–5, one row per dimension. */
export function normalizeScores(scores: DimensionScore[]): DimensionScore[] {
  const known = new Set(DIMENSIONS.map((d) => d.id));
  const seen = new Set<string>();
  const out: DimensionScore[] = [];
  for (const s of scores) {
    if (!known.has(s.dimension) || seen.has(s.dimension)) continue;
    seen.add(s.dimension);
    out.push({ ...s, score: Math.max(0, Math.min(5, Math.round(num(s.score)))) });
  }
  return out;
}

export function assessmentOf(week: string, scores: DimensionScore[]): Assessment {
  const clean = normalizeScores(scores);
  const average = clean.length ? Math.round((clean.reduce((t, s) => t + s.score, 0) / clean.length) * 100) / 100 : null;
  return { week, scores: clean, average };
}

async function readJson<T>(env: Env, key: string, fallback: T): Promise<T> {
  const raw = await getSetting(env, key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'platform_review_unreadable', key, error: String(error) }));
    return fallback;
  }
}

export const loadAssessment = (env: Env, week: string): Promise<Assessment | null> =>
  readJson<Assessment | null>(env, `${ASSESSMENT_PREFIX}${week}`, null);

export async function latestAssessment(env: Env): Promise<Assessment | null> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key LIKE ? ORDER BY key DESC LIMIT 1')
    .bind(`${ASSESSMENT_PREFIX}%`).first<{ value: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as Assessment;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'platform_review_unreadable', key: 'latest', error: String(error) }));
    return null;
  }
}

export const loadLessons = (env: Env): Promise<Lesson[]> => readJson<Lesson[]>(env, LESSONS_SETTING, []);

/** Adds new lessons (dedup by text), newest first, keeps the last LESSONS_MAX. */
export function mergeLessons(existing: Lesson[], added: Lesson[]): Lesson[] {
  const key = (l: Lesson): string => l.lesson.trim().toLowerCase();
  const seen = new Set(existing.map(key));
  const fresh = added.filter((l) => l.lesson.trim() && !seen.has(key(l)) && seen.add(key(l)));
  return [...fresh, ...existing].slice(0, LESSONS_MAX);
}

export async function saveReview(env: Env, assessment: Assessment, lessons: Lesson[], now: number): Promise<void> {
  const at = new Date(now).toISOString();
  await setSetting(env, `${ASSESSMENT_PREFIX}${assessment.week}`, JSON.stringify(assessment), at);
  if (lessons.length) await setSetting(env, LESSONS_SETTING, JSON.stringify(mergeLessons(await loadLessons(env), lessons)), at);
}

/** Request-flow numbers over 30 days: the functional evidence the rubric's fn_* dimensions are judged by. */
async function flowNumbers(env: Env, now: number): Promise<string[]> {
  const since = new Date(now - 30 * DAY_MS).toISOString();
  const [flow, events, comments] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS created,
         AVG(CASE WHEN decided_at IS NOT NULL THEN (julianday(decided_at) - julianday(created_at)) * 24 END) AS to_decide,
         AVG(CASE WHEN delivered_at IS NOT NULL AND started_at IS NOT NULL THEN (julianday(delivered_at) - julianday(started_at)) * 24 END) AS to_deliver,
         AVG(CASE WHEN closed_at IS NOT NULL AND delivered_at IS NOT NULL AND status = 'accepted' THEN (julianday(closed_at) - julianday(delivered_at)) * 24 END) AS to_accept,
         SUM(CASE WHEN status NOT IN ('accepted', 'rejected', 'cancelled') AND created_at < ? THEN 1 ELSE 0 END) AS aging
       FROM requests WHERE created_at >= ?`,
    ).bind(new Date(now - 7 * DAY_MS).toISOString(), since).first<Row>(),
    env.DB.prepare(
      `SELECT kind, COUNT(*) AS n FROM events WHERE created_at >= ?
         AND kind IN ('action:request_info', 'action:reopen', 'action:reject', 'action:cancel', 'action:accept', 'action:deliver')
       GROUP BY kind ORDER BY kind`,
    ).bind(since).all<Row>(),
    env.DB.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT request_id) AS r FROM comments WHERE created_at >= ?').bind(since).first<Row>(),
  ]);
  return [
    `- Yêu cầu mới: ${num(flow?.created)}; còn mở quá 7 ngày: ${num(flow?.aging)}`,
    `- Trung bình gửi → duyệt: ${hours(flow?.to_decide)}; bắt đầu → bàn giao: ${hours(flow?.to_deliver)}; bàn giao → nghiệm thu: ${hours(flow?.to_accept)}`,
    `- Sự kiện: ${events.results.length ? events.results.map((e) => `${String(e.kind).replace('action:', '')} ${num(e.n)}`).join(', ') : 'không có'}`,
    `- Bình luận: ${num(comments?.n)} trên ${num(comments?.r)} yêu cầu`,
  ];
}

const scoreLine = (s: DimensionScore): string => `- ${s.dimension}: ${s.score}/5 — ${s.evidence}${s.gap ? ` | Thiếu: ${s.gap}` : ''}`;

/** Everything the loop needs to score the platform this week, as prompt text. */
export async function platformReviewText(env: Env, now: number, previousWeek: string): Promise<string> {
  const [knowledge, flow, previous, lessons, growth] = await Promise.all([
    readKnowledge(env, PLATFORM_PROJECT), flowNumbers(env, now), loadAssessment(env, previousWeek), loadLessons(env), readGrowthConfig(env),
  ]);
  const snapshot = knowledge.snapshot.length > SNAPSHOT_MAX ? `${knowledge.snapshot.slice(0, SNAPSHOT_MAX)}…` : knowledge.snapshot;
  const stale = staleKnowledge(new Date(now), { industryReviewDays: growth.config.benchmark_review_days });
  const none = ['(không có)'];
  return [
    '# Thang đánh giá nền tảng (chấm 0–5 mỗi tiêu chí)', rubricText(),
    '', '# Kiến thức thiết kế (căn cứ chấm và định hướng)', knowledgeDigest(),
    '', '# Kiến thức thiết kế cần rà soát lại (mã · nguồn · lý do)',
    ...(stale.length ? stale.map((k) => `- ${k.id} · ${k.source} · ${k.reason}`) : none),
    '', '# Bài học đã tự rút ra các tuần trước', ...(lessons.length ? lessons.map((l) => `- [${l.area}] ${l.lesson}${l.source ? ` (${l.source})` : ''}`) : none),
    '', `# Chấm điểm tuần trước (${previousWeek})`,
    ...(previous?.scores.length ? [`Trung bình ${previous.average ?? '—'}/5`, ...previous.scores.map(scoreLine)] : ['(chưa có)']),
    '', '# Số liệu luồng yêu cầu (30 ngày)', ...flow,
    '', `# Ảnh chụp mã nguồn nền tảng (${knowledge.commit_sha ? knowledge.commit_sha.slice(0, 12) : 'chưa có'})`,
    snapshot || '(chưa có ảnh chụp mã nguồn)',
  ].join('\n');
}
