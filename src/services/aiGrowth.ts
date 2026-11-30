import { forbidden } from '../env';
import { requestCode } from '../shared';
import { looseText } from './alertKeys';
import { isoWeekLabel } from './autonomyCalc';
import { isStaff, type Ctx } from './context';
import { readGrowthConfig } from './demoGrowthConfig';
import { DAY, vnDate, weekStart } from './performanceCalc';

/**
 * Weekly AI-growth metrics (RT-1407 slice 4, ADR 0152): is the AI finishing more requests, right the first time, for less,
 * without the same defect coming back? Per Vietnam ISO week (Monday 00:00 UTC+7), hub-wide or for one project, read
 * straight from D1 so any week can be reproduced (docs/METRICS.md):
 * - finished: requests accepted in the week (status accepted, closed_at in the week);
 * - ai_finished: of those, the ones whose last delivery was made by an AI session (events action:deliver, actor_kind agent);
 * - first_pass: AI-finished requests never reopened or sent back (no action:reopen event at all);
 * - cost per request: AI work-log VND over each AI-finished request's life, averaged; hub-wide also the week's model usage
 *   USD (ai_usage) over the AI-finished count;
 * - recurring defects: bugs filed in the week whose title matches a bug of the same project that was already closed, filed
 *   within demo_growth.recurring_days before (word overlap of the accent-free title >= demo_growth.recurring_similarity);
 * - escaped defects: reopen events by a person on a delivered request in the week.
 */

export const DEFAULT_WEEKS = 8;
export const MAX_WEEKS = 26;

interface ClosedRow { id: number; project_id: string; closed_at: string; deliverer_kind: string | null; reopens: number; ai_vnd: number }
interface BugRow { id: number; project_id: string; title: string; created_at: string; closed_at: string | null }
interface StampRow { project_id: string; created_at: string }
interface UsageRow { cost_usd: number; created_at: string }

export interface RecurringDefect { request: string; project: string; title: string; repeats: string; similarity: number }
export interface AiGrowthWeek {
  week: string; start: string; end: string;
  finished: number; ai_finished: number;
  /** Share (0-100) of finished requests that the AI finished; null when nothing finished. */
  ai_share_pct: number | null;
  first_pass: { clean: number; of: number; pct: number | null };
  cost: { ai_vnd_per_rt: number | null; usd_per_rt: number | null };
  recurring_defects: { count: number; items: RecurringDefect[] };
  escaped_defects: number;
}

const pct = (part: number, whole: number): number | null => (whole ? Math.round((part / whole) * 1000) / 10 : null);
const words = (title: string): Set<string> => new Set(looseText(title).split(' ').filter((w) => w.length > 1 && w !== '#'));

/** Word overlap (Jaccard) of two titles, accents, case, numbers and ids taken out. */
export function titleSimilarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (x.size < 2 || y.size < 2) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both += 1;
  return both / (x.size + y.size - both);
}

/** Bugs of [from, to) that repeat an earlier, already closed bug of the same project filed within windowMs before. */
export function recurringDefects(bugs: BugRow[], from: number, to: number, windowMs: number, similarity: number): RecurringDefect[] {
  const out: RecurringDefect[] = [];
  for (const bug of bugs) {
    const at = Date.parse(bug.created_at);
    if (at < from || at >= to) continue;
    let best: { row: BugRow; score: number } | null = null;
    for (const before of bugs) {
      if (before.id === bug.id || before.project_id !== bug.project_id || !before.closed_at) continue;
      const filed = Date.parse(before.created_at);
      if (filed >= at || filed < at - windowMs || Date.parse(before.closed_at) > at) continue;
      const score = titleSimilarity(bug.title, before.title);
      if (score >= similarity && (!best || score > best.score)) best = { row: before, score };
    }
    if (best) out.push({ request: requestCode(bug.id), project: bug.project_id, title: bug.title, repeats: requestCode(best.row.id), similarity: Math.round(best.score * 100) / 100 });
  }
  return out;
}

export function weekOf(closed: ClosedRow[], from: number, to: number, usd: number | null): Omit<AiGrowthWeek, 'week' | 'start' | 'end' | 'recurring_defects' | 'escaped_defects'> {
  const done = closed.filter((r) => { const t = Date.parse(r.closed_at); return t >= from && t < to; });
  const ai = done.filter((r) => r.deliverer_kind === 'agent');
  const clean = ai.filter((r) => Number(r.reopens) === 0).length;
  const vnd = ai.reduce((s, r) => s + Number(r.ai_vnd), 0);
  return {
    finished: done.length, ai_finished: ai.length, ai_share_pct: pct(ai.length, done.length),
    first_pass: { clean, of: ai.length, pct: pct(clean, ai.length) },
    cost: { ai_vnd_per_rt: ai.length ? Math.round(vnd / ai.length) : null, usd_per_rt: usd !== null && ai.length ? Math.round((usd / ai.length) * 1000) / 1000 : null },
  };
}

export interface AiGrowthQuery { project?: string; weeks?: number; now?: number }

export async function aiGrowth(ctx: Ctx, query: AiGrowthQuery = {}) {
  if (!isStaff(ctx)) throw forbidden();
  const now = query.now ?? Date.now();
  const weeks = Math.min(MAX_WEEKS, Math.max(1, Math.floor(Number(query.weeks)) || DEFAULT_WEEKS));
  const project = query.project?.trim() || null;
  const { config } = await readGrowthConfig(ctx.env);
  const windowMs = config.recurring_days * DAY;
  const end = weekStart(now) + 7 * DAY;
  const start = end - weeks * 7 * DAY;
  const [startIso, endIso] = [new Date(start).toISOString(), new Date(end).toISOString()];
  const scope = project ? ' AND r.project_id = ?' : '';
  const binds = project ? [project] : [];
  const db = ctx.env.DB;
  const [closed, bugs, escaped, usage] = await Promise.all([
    db.prepare(
      `SELECT r.id, r.project_id, r.closed_at,
         (SELECT e.actor_kind FROM events e WHERE e.request_id = r.id AND e.kind = 'action:deliver' ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS deliverer_kind,
         (SELECT COUNT(*) FROM events e WHERE e.request_id = r.id AND e.kind = 'action:reopen') AS reopens,
         (SELECT COALESCE(SUM(w.amount_vnd), 0) FROM work_logs w WHERE w.request_id = r.id AND w.kind = 'ai') AS ai_vnd
       FROM requests r WHERE r.status = 'accepted' AND r.closed_at >= ? AND r.closed_at < ?${scope}`,
    ).bind(startIso, endIso, ...binds).all<ClosedRow>(),
    db.prepare(
      `SELECT r.id, r.project_id, r.title, r.created_at, r.closed_at FROM requests r
        WHERE r.type = 'bug' AND r.merged_into IS NULL AND r.created_at >= ? AND r.created_at < ?${scope} ORDER BY r.id`,
    ).bind(new Date(start - windowMs).toISOString(), endIso, ...binds).all<BugRow>(),
    db.prepare(
      `SELECT r.project_id, e.created_at FROM events e JOIN requests r ON r.id = e.request_id
        WHERE e.kind = 'action:reopen' AND e.actor_kind <> 'agent' AND e.created_at >= ? AND e.created_at < ?${scope}
          AND EXISTS (SELECT 1 FROM events d WHERE d.request_id = e.request_id AND d.kind = 'action:deliver' AND d.created_at < e.created_at)`,
    ).bind(startIso, endIso, ...binds).all<StampRow>(),
    project ? Promise.resolve({ results: [] as UsageRow[] })
      : db.prepare('SELECT cost_usd, created_at FROM ai_usage WHERE created_at >= ? AND created_at < ?').bind(startIso, endIso).all<UsageRow>(),
  ]);
  const inWeek = (iso: string, from: number, to: number) => { const t = Date.parse(iso); return t >= from && t < to; };
  const out: AiGrowthWeek[] = [];
  for (let i = 0; i < weeks; i += 1) {
    const to = end - i * 7 * DAY;
    const from = to - 7 * DAY;
    const usd = project ? null : usage.results.filter((u) => inWeek(u.created_at, from, to)).reduce((s, u) => s + Number(u.cost_usd), 0);
    const recurring = recurringDefects(bugs.results, from, to, windowMs, config.recurring_similarity);
    out.push({
      week: isoWeekLabel(vnDate(from)), start: new Date(from).toISOString(), end: new Date(to).toISOString(),
      ...weekOf(closed.results, from, to, usd),
      recurring_defects: { count: recurring.length, items: recurring },
      escaped_defects: escaped.results.filter((e) => inWeek(e.created_at, from, to)).length,
    });
  }
  const [latest, previous] = out;
  const change = (pick: (w: AiGrowthWeek) => number | null): number | null => {
    const a = latest ? pick(latest) : null;
    const b = previous ? pick(previous) : null;
    return a === null || b === null ? null : Math.round((a - b) * 10) / 10;
  };
  return {
    project, weeks: out,
    // The current week is partial: compare it with the one before only as a running figure.
    change: {
      ai_finished: change((w) => w.ai_finished), first_pass_pct: change((w) => w.first_pass.pct),
      ai_vnd_per_rt: change((w) => w.cost.ai_vnd_per_rt), recurring_defects: change((w) => w.recurring_defects.count),
    },
    settings: { recurring_days: config.recurring_days, recurring_similarity: config.recurring_similarity },
  };
}
