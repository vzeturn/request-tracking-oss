import type { Env } from '../env';
import { loopCap } from './aiLoop';
import { getSetting, setSetting } from './settings';

/**
 * Weekly scorecard of the self-improvement loop (ADR 0029): how much work the hub's AI finished end-to-end against
 * how much needed a human, and what each finished piece cost. Stored per week so the next review compares.
 */

const DAY_MS = 86_400_000;
export const SCORE_PREFIX = 'self_improve_score:';
export const SPEND_KINDS = ['triage', 'intake', 'brief', 'ops', 'accept', 'improve', 'customer', 'health'] as const;
type SpendKind = (typeof SPEND_KINDS)[number];

export interface Scorecard {
  week: string;
  /** Work the AI finished with no human step: approvals by the AI, ops requests done, AI checks that passed plus other acceptances by the AI or the rule. */
  ai: { auto_approved: number; ops_done: number; ai_accepted: number };
  /** The same steps when a human did them, or the AI handed them over. */
  human: { approved: number; ops_handed_over: number; accepted: number; checks_handed_over: number };
  /** ai ÷ (ai + human), 0..1; null when nothing happened. */
  ai_share: number | null;
  /** AI spend over the 7 days (USD), by kind. */
  spend: Record<SpendKind, number>;
  spend_total: number;
  /** spend_total ÷ AI-finished steps; null when the AI finished nothing. */
  usd_per_ai_step: number | null;
  /** Caps reached this month so far. */
  cap_hits: string[];
  /** Pre-review readings over the 7 days and how many read a cached prefix (RT-0175); absent on older cards. */
  triage_cache?: TriageCacheStats;
  /** Acceptance-check readings over the 7 days and cache hits among them (ADR 0068); absent on older cards. */
  accept_cache?: TriageCacheStats;
  /** Re-checks of a request over the 7 days: those that called the AI and those that kept the earlier verdict (ADR 0068). */
  accept_reruns?: { ai: number; reused: number };
  /** Requests whose acceptance the AI did in full over the 7 days: a check with every criterion met, or an accept by the AI or the rule (RT-0395). */
  ai_fully_accepted?: number;
  /** Files the acceptance assistant opened over the 7 days and the estimated USD their content took (inside spend.accept, RT-0395). */
  accept_file_reads?: { reads: number; usd: number };
}

export interface TriageCacheStats { readings: number; hits: number; read_tokens: number; write_tokens: number; saved_usd: number }

const AI_ACTOR = "(instr(actor, 'AI') > 0 OR actor = 'Hệ thống (tự nghiệm thu)')";
const round = (n: number, digits = 4): number => Math.round(n * 10 ** digits) / 10 ** digits;
const capOf = (value: string | undefined, fallback: number): number => (Number(value) > 0 ? Number(value) : fallback);

/** Pure: the ratios from the raw counts (tested on its own). */
export function scoreFrom(
  week: string, ai: Scorecard['ai'], human: Scorecard['human'], spendRows: Array<{ kind: string; usd: number }>, capHits: string[],
): Scorecard {
  const spend = Object.fromEntries(SPEND_KINDS.map((k) => [k, 0])) as Record<SpendKind, number>;
  for (const row of spendRows) if ((SPEND_KINDS as readonly string[]).includes(row.kind)) spend[row.kind as SpendKind] = round(Number(row.usd) || 0);
  const aiSteps = ai.auto_approved + ai.ops_done + ai.ai_accepted;
  const humanSteps = human.approved + human.ops_handed_over + human.accepted + human.checks_handed_over;
  const spendTotal = round(Object.values(spend).reduce((s, v) => s + v, 0));
  return {
    week, ai, human,
    ai_share: aiSteps + humanSteps > 0 ? round(aiSteps / (aiSteps + humanSteps)) : null,
    spend, spend_total: spendTotal,
    usd_per_ai_step: aiSteps > 0 ? round(spendTotal / aiSteps) : null,
    cap_hits: capHits,
  };
}

const count = async (env: Env, sql: string, ...binds: unknown[]): Promise<number> =>
  Number((await env.DB.prepare(sql).bind(...binds).first<number>('n')) ?? 0);

/** Counts the 7 days before `now` and keys the card by `week`. */
export async function computeScorecard(env: Env, now: number, week: string): Promise<Scorecard> {
  const since = new Date(now - 7 * DAY_MS).toISOString();
  const month = `${new Date(now).toISOString().slice(0, 7)}-01T00:00:00.000Z`;
  const events = (kind: string, ai: boolean) =>
    count(env, `SELECT COUNT(*) AS n FROM events WHERE kind = ? AND created_at >= ? AND ${ai ? '' : 'NOT '}${AI_ACTOR}`, kind, since);
  // An acceptance the AI completed is a check with every criterion met (accepted at once or pass noted for the partner).
  // An accept event on a request that already had such a check is the same step, not a second one, whoever clicked it.
  const accepts = (ai: boolean) => count(env,
    `SELECT COUNT(*) AS n FROM events e WHERE e.kind = 'action:accept' AND e.created_at >= ? AND ${ai ? '' : 'NOT '}${AI_ACTOR}
       AND NOT EXISTS (SELECT 1 FROM accept_checks c WHERE c.request_id = e.request_id AND c.state = 'pass' AND c.created_at <= e.created_at)`, since);
  const [autoApproved, opsDone, aiPasses, aiAccepted, approved, opsHanded, accepted, checksHanded] = await Promise.all([
    events('action:approve', true),
    count(env, "SELECT COUNT(*) AS n FROM ops_runs WHERE state = 'done' AND created_at >= ?", since),
    count(env, "SELECT COUNT(*) AS n FROM accept_checks WHERE state = 'pass' AND created_at >= ?", since),
    accepts(true),
    events('action:approve', false),
    count(env, "SELECT COUNT(*) AS n FROM ops_runs WHERE state IN ('needs_code', 'needs_owner', 'failed') AND created_at >= ?", since),
    accepts(false),
    count(env, "SELECT COUNT(*) AS n FROM accept_checks WHERE state IN ('fail', 'missing_evidence', 'failed') AND created_at >= ?", since),
  ]);
  const [week7, monthRows] = await Promise.all([
    env.DB.prepare('SELECT kind, SUM(cost_usd) AS usd FROM ai_usage WHERE created_at >= ? GROUP BY kind').bind(since).all<{ kind: string; usd: number }>(),
    env.DB.prepare('SELECT kind, SUM(cost_usd) AS usd FROM ai_usage WHERE created_at >= ? GROUP BY kind').bind(month).all<{ kind: string; usd: number }>(),
  ]);
  const monthBy = new Map(monthRows.results.map((r) => [r.kind, Number(r.usd) || 0]));
  const caps: Array<[string, string[], number]> = [
    ['triage', ['triage'], capOf(env.TRIAGE_MONTHLY_USD, 20)],
    ['ops', ['ops'], capOf(env.OPS_MONTHLY_USD, 20)],
    ['accept+improve', ['accept', 'improve'], loopCap(env)],
  ];
  const capHits = caps.filter(([, kinds, limit]) => kinds.reduce((s, k) => s + (monthBy.get(k) ?? 0), 0) >= limit).map(([name]) => name);
  const card = scoreFrom(
    week,
    { auto_approved: autoApproved, ops_done: opsDone, ai_accepted: aiPasses + aiAccepted },
    { approved, ops_handed_over: opsHanded, accepted, checks_handed_over: checksHanded },
    week7.results, capHits,
  );
  return {
    ...card,
    triage_cache: await cacheStats(env, since, 'triage'),
    accept_cache: await cacheStats(env, since, 'accept'),
    accept_reruns: await acceptReruns(env, since),
    ai_fully_accepted: await count(env,
      `SELECT COUNT(DISTINCT request_id) AS n FROM (
         SELECT request_id FROM accept_checks WHERE state = 'pass' AND created_at >= ?
         UNION SELECT request_id FROM events WHERE kind = 'action:accept' AND created_at >= ? AND ${AI_ACTOR})`, since, since),
    accept_file_reads: await fileReads(env, since),
  };
}

async function cacheStats(env: Env, since: string, kind: 'triage' | 'accept'): Promise<TriageCacheStats> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS readings, COALESCE(SUM(cache_read > 0), 0) AS hits, COALESCE(SUM(cache_read), 0) AS read_tokens,
            COALESCE(SUM(cache_write), 0) AS write_tokens, COALESCE(SUM(list_cost_usd - cost_usd), 0) AS saved_usd
       FROM ai_usage WHERE kind = ? AND created_at >= ?`,
  ).bind(kind, since).first<Record<string, number>>();
  return {
    readings: Number(row?.readings ?? 0), hits: Number(row?.hits ?? 0), read_tokens: Number(row?.read_tokens ?? 0),
    write_tokens: Number(row?.write_tokens ?? 0), saved_usd: round(Number(row?.saved_usd ?? 0)),
  };
}

/** Checks created in the window of a request that already had an earlier check: how many called the AI, how many kept a verdict. */
async function acceptReruns(env: Env, since: string): Promise<{ ai: number; reused: number }> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(c.reused_from IS NOT NULL), 0) AS reused,
            COALESCE(SUM(c.reused_from IS NULL AND c.state <> 'running' AND c.model <> ''), 0) AS ai
       FROM accept_checks c
      WHERE c.created_at >= ? AND EXISTS (SELECT 1 FROM accept_checks p WHERE p.request_id = c.request_id AND p.id < c.id)`,
  ).bind(since).first<Record<string, number>>();
  return { ai: Number(row?.ai ?? 0), reused: Number(row?.reused ?? 0) };
}

/** read_attachment reads of the acceptance checks in the window and their estimated cost (ADR 0089). */
async function fileReads(env: Env, since: string): Promise<{ reads: number; usd: number }> {
  const row = await env.DB.prepare(
    'SELECT COALESCE(SUM(file_reads), 0) AS reads, COALESCE(SUM(file_read_usd), 0) AS usd FROM accept_checks WHERE created_at >= ?',
  ).bind(since).first<Record<string, number>>();
  return { reads: Number(row?.reads ?? 0), usd: round(Number(row?.usd ?? 0)) };
}

export async function loadScorecard(env: Env, week: string): Promise<Scorecard | null> {
  const raw = await getSetting(env, `${SCORE_PREFIX}${week}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Scorecard;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'scorecard_unreadable', week, error: String(error) }));
    return null;
  }
}

export async function saveScorecard(env: Env, card: Scorecard, now: number): Promise<void> {
  await setSetting(env, `${SCORE_PREFIX}${card.week}`, JSON.stringify(card), new Date(now).toISOString());
}

const pct = (v: number | null): string => (v === null ? '—' : `${Math.round(v * 100)}%`);
const usd = (v: number | null): string => (v === null ? '—' : v.toFixed(3));
const delta = (now: number | null, before: number | null | undefined, fmt: (v: number) => string): string =>
  now === null || before === null || before === undefined ? '' : ` (tuần trước ${fmt(before)})`;

/** Markdown for the prompt and for each proposal's description. */
export function scorecardText(card: Scorecard, previous: Scorecard | null): string {
  const aiSteps = card.ai.auto_approved + card.ai.ops_done + card.ai.ai_accepted;
  const humanSteps = card.human.approved + card.human.ops_handed_over + card.human.accepted + card.human.checks_handed_over;
  return [
    `| Chỉ số (7 ngày, tuần ${card.week}) | Giá trị |`,
    '|---|---|',
    `| Bước AI tự làm trọn (duyệt / vận hành xong / nghiệm thu) | ${aiSteps} (${card.ai.auto_approved} / ${card.ai.ops_done} / ${card.ai.ai_accepted}) |`,
    `| Bước cần người (duyệt / vận hành chuyển người / nghiệm thu / kiểm tra chuyển người) | ${humanSteps} (${card.human.approved} / ${card.human.ops_handed_over} / ${card.human.accepted} / ${card.human.checks_handed_over}) |`,
    `| Tỷ lệ AI tự làm | ${pct(card.ai_share)}${delta(card.ai_share, previous?.ai_share, (v) => pct(v))} |`,
    `| Chi phí AI (USD) | ${card.spend_total.toFixed(3)}${delta(card.spend_total, previous?.spend_total, (v) => v.toFixed(3))} |`,
    `| Theo loại (xem trước / tiếp nhận / tóm tắt / vận hành / nghiệm thu / tự nâng cấp / khách hàng / tự kiểm tra) | ${SPEND_KINDS.map((k) => card.spend[k].toFixed(3)).join(' / ')} |`,
    `| Chi phí mỗi bước AI tự làm (USD) | ${usd(card.usd_per_ai_step)}${delta(card.usd_per_ai_step, previous?.usd_per_ai_step, (v) => v.toFixed(3))} |`,
    `| Trần chi phí đã chạm tháng này | ${card.cap_hits.length ? card.cap_hits.join(', ') : 'không'} |`,
    card.triage_cache ? `| Bộ nhớ đệm xem trước (lần trúng / lần đọc · token đọc lại / ghi · USD tiết kiệm) | ${card.triage_cache.hits} / ${card.triage_cache.readings} · ${card.triage_cache.read_tokens} / ${card.triage_cache.write_tokens} · ${card.triage_cache.saved_usd.toFixed(3)} |` : '',
    card.accept_cache ? `| Bộ nhớ đệm nghiệm thu (lần trúng / lần đọc · token đọc lại / ghi · USD tiết kiệm) | ${card.accept_cache.hits} / ${card.accept_cache.readings} · ${card.accept_cache.read_tokens} / ${card.accept_cache.write_tokens} · ${card.accept_cache.saved_usd.toFixed(3)} |` : '',
    card.accept_reruns ? `| Nghiệm thu chạy lại (gọi AI / giữ kết luận cũ) | ${card.accept_reruns.ai} / ${card.accept_reruns.reused} |` : '',
    card.ai_fully_accepted !== undefined ? `| Yêu cầu AI nghiệm thu trọn | ${card.ai_fully_accepted}${delta(card.ai_fully_accepted, previous?.ai_fully_accepted, String)} |` : '',
    card.accept_file_reads ? `| Lượt AI nghiệm thu mở tệp (số lượt, kể cả bị từ chối · USD ước tính, nằm trong chi phí nghiệm thu) | ${card.accept_file_reads.reads} · ${card.accept_file_reads.usd.toFixed(3)} |` : '',
    previous ? '' : '\n_Chưa có bảng điểm tuần trước để so sánh._',
  ].filter(Boolean).join('\n');
}
