import { invalid, nowIso, type Env } from '../env';
import { getSetting, setSetting } from './settings';
import type { Finding } from './healthCheck';
import type { WorkModel, WorkRoute } from './workRouting';

/**
 * AI cost per project with a weekly and a monthly cap (RT-1176). Cost is the list price of the coding sessions
 * (ai_session_usage); a row without a project is attributed to the project of the requests the session worked
 * (ai_session_requests), else it stays "unassigned". Caps come from one setting with an expiry, like the day cap
 * (RT-1000): {"week_usd", "month_usd", "until", "projects": {id: {"week_usd", "month_usd"}}}; past `until` the
 * defaults apply again. Early warning at 70% (low) and 90% (medium); at 100% the soft cap is reached and the route
 * of new work drops one model tier (see downgradeRoute), never below Sonnet.
 */
export const PROJECT_COST_SETTING = 'project_cost_caps';
export const DEFAULT_WEEK_USD = 150;
export const DEFAULT_MONTH_USD = 500;
export const WARN_PCT = 70;
export const CRITICAL_PCT = 90;
export const UNASSIGNED = '(chưa gán)';

export type CostLevel = 'ok' | 'warn' | 'critical' | 'capped';
export interface Caps { week_usd: number; month_usd: number }
export interface ProjectCostRow {
  project: string; name: string; week_usd: number; month_usd: number; week_cap: number; month_cap: number;
  week_pct: number; month_pct: number; level: CostLevel;
}

const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const vnDay = (ms: number): string => new Date(ms + 7 * 3600_000).toISOString().slice(0, 10);

interface Stored { week_usd?: unknown; month_usd?: unknown; until?: unknown; projects?: Record<string, { week_usd?: unknown; month_usd?: unknown }> }

/** Caps in force at `now`: a project's own, else the global one, else the default; an expired or unreadable setting is ignored. */
export async function capsOf(env: Env, now: number): Promise<(project: string) => Caps> {
  const fallback = (): Caps => ({ week_usd: DEFAULT_WEEK_USD, month_usd: DEFAULT_MONTH_USD });
  const raw = await getSetting(env, PROJECT_COST_SETTING);
  if (!raw) return fallback;
  let stored: Stored;
  try { stored = JSON.parse(raw) as Stored; } catch (error) {
    console.warn(JSON.stringify({ event: 'project_cost_caps_invalid', error: error instanceof Error ? error.name : 'Error' }));
    return fallback;
  }
  const until = typeof stored.until === 'string' ? Date.parse(stored.until) : NaN;
  if (!Number.isFinite(until) || until <= now) return fallback;
  return (project) => {
    const own = stored.projects?.[project];
    return {
      week_usd: positive(own?.week_usd) ?? positive(stored.week_usd) ?? DEFAULT_WEEK_USD,
      month_usd: positive(own?.month_usd) ?? positive(stored.month_usd) ?? DEFAULT_MONTH_USD,
    };
  };
}

export const levelOf = (pct: number): CostLevel => (pct >= 100 ? 'capped' : pct >= CRITICAL_PCT ? 'critical' : pct >= WARN_PCT ? 'warn' : 'ok');
const RANK: Record<CostLevel, number> = { ok: 0, warn: 1, critical: 2, capped: 3 };

/** One row per project (plus unassigned when it has cost): week = last 7 Vietnam days, month = calendar month. */
export async function projectCostTable(env: Env, now: number): Promise<ProjectCostRow[]> {
  const today = vnDay(now);
  const weekFrom = vnDay(now - 6 * 86_400_000);
  const monthFrom = `${today.slice(0, 7)}-01`;
  const from = weekFrom < monthFrom ? weekFrom : monthFrom;
  const { results } = await env.DB.prepare(
    `SELECT COALESCE(u.project_id, (SELECT r.project_id FROM ai_session_requests sr JOIN requests r ON r.id = sr.request_id
                                     WHERE sr.session_id = u.session_id ORDER BY sr.request_id LIMIT 1), '') AS project,
            SUM(CASE WHEN u.day >= ?2 THEN u.list_cost_usd ELSE 0 END) AS week_usd,
            SUM(CASE WHEN u.day >= ?3 THEN u.list_cost_usd ELSE 0 END) AS month_usd
       FROM ai_session_usage u WHERE u.day >= ?1 AND u.day <= ?4 GROUP BY project`,
  ).bind(from, weekFrom, monthFrom, today).all<{ project: string; week_usd: number; month_usd: number }>();
  const spent = new Map(results.map((r) => [r.project, r]));
  const projects = (await env.DB.prepare('SELECT id, name FROM projects ORDER BY id').all<{ id: string; name: string }>()).results;
  const caps = await capsOf(env, now);
  const round = (n: number): number => Math.round(n * 100) / 100;
  const rows: ProjectCostRow[] = projects.map((p) => {
    const s = spent.get(p.id);
    const c = caps(p.id);
    const week = Number(s?.week_usd ?? 0);
    const month = Number(s?.month_usd ?? 0);
    const wp = Math.round((week / c.week_usd) * 100);
    const mp = Math.round((month / c.month_usd) * 100);
    const lw = levelOf(wp);
    const lm = levelOf(mp);
    return {
      project: p.id, name: p.name, week_usd: round(week), month_usd: round(month), week_cap: c.week_usd, month_cap: c.month_usd,
      week_pct: wp, month_pct: mp, level: RANK[lw] >= RANK[lm] ? lw : lm,
    };
  });
  const loose = spent.get('');
  if (loose && (Number(loose.week_usd) > 0 || Number(loose.month_usd) > 0)) {
    rows.push({
      project: '', name: UNASSIGNED, week_usd: round(Number(loose.week_usd)), month_usd: round(Number(loose.month_usd)),
      week_cap: 0, month_cap: 0, week_pct: 0, month_pct: 0, level: 'ok',
    });
  }
  return rows;
}

/** Health findings: 70% and 90% early warnings and the soft cap, one per project and level. */
export async function projectCostFindings(env: Env, now: number): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const row of await projectCostTable(env, now)) {
    if (row.level === 'ok') continue;
    const period = row.week_pct >= row.month_pct ? 'tuần' : 'tháng';
    const pct = Math.max(row.week_pct, row.month_pct);
    out.push({
      key: `project_cost_${row.project}_${row.level}`,
      severity: row.level === 'warn' ? 'low' : 'medium', fixed: false,
      title: `${row.name}: AI đã dùng ${pct}% trần ${period}${row.level === 'capped' ? ' (chạm trần mềm, model việc mới được hạ bậc)' : ''}`,
      detail: `Tuần $${row.week_usd}/$${row.week_cap}, tháng $${row.month_usd}/$${row.month_cap} (giá niêm yết). ` +
        'Nâng trần bằng set_project_cost_cap (có hạn) nếu việc đáng tiền, hoặc cắt việc nặng.',
    });
  }
  return out;
}

const DOWN: Record<WorkModel, WorkModel> = { fable: 'opus', opus: 'sonnet', sonnet: 'sonnet', haiku: 'haiku' };

/** At the soft cap the implementer drops one tier (never below Sonnet) and an Opus/Fable reviewer drops to Sonnet; the reason records it. */
export function downgradeRoute(route: WorkRoute): WorkRoute {
  const model = DOWN[route.model];
  const reviewer = route.reviewer === 'opus' || route.reviewer === 'fable' ? 'sonnet' : route.reviewer;
  if (model === route.model && reviewer === route.reviewer) return route;
  return { ...route, model, reviewer, reason: `${route.reason}; project at soft AI cost cap (RT-1176): ${route.model}/${route.reviewer} -> ${model}/${reviewer}` };
}

export async function projectAtCap(env: Env, project: string, now: number): Promise<boolean> {
  return (await projectCostTable(env, now)).some((r) => r.project === project && r.level === 'capped');
}

interface CapInput { project?: unknown; week_usd?: unknown; month_usd?: unknown; until?: unknown }
/** Sets caps with an expiry (staff check is the caller's). project omitted = the global caps. */
export async function setProjectCostCap(env: Env, input: CapInput, now: number): Promise<Stored> {
  const until = typeof input.until === 'string' ? Date.parse(input.until) : NaN;
  if (!Number.isFinite(until) || until <= now || until > now + 92 * 86_400_000) throw invalid('until phải là thời điểm ISO trong tương lai, tối đa 92 ngày.');
  const week = input.week_usd === undefined ? null : positive(input.week_usd);
  const month = input.month_usd === undefined ? null : positive(input.month_usd);
  if (week === null && month === null) throw invalid('Cần week_usd hoặc month_usd là số dương.');
  const raw = await getSetting(env, PROJECT_COST_SETTING);
  let stored: Stored = {};
  if (raw) {
    try { stored = JSON.parse(raw) as Stored; } catch (error) {
      throw invalid(`${PROJECT_COST_SETTING} không đọc được (${error instanceof Error ? error.name : 'Error'}); sửa trước.`);
    }
  }
  const target: { week_usd?: number; month_usd?: number } = {};
  if (week !== null) target.week_usd = week;
  if (month !== null) target.month_usd = month;
  if (typeof input.project === 'string' && input.project) {
    const known = await env.DB.prepare('SELECT 1 AS ok FROM projects WHERE id = ?').bind(input.project).first<{ ok: number }>();
    if (!known) throw invalid(`Dự án ${input.project} không tồn tại.`);
    stored.projects = { ...stored.projects, [input.project]: { ...stored.projects?.[input.project], ...target } };
  } else {
    Object.assign(stored, target);
  }
  stored.until = new Date(until).toISOString();
  await setSetting(env, PROJECT_COST_SETTING, JSON.stringify(stored), nowIso());
  return stored;
}
