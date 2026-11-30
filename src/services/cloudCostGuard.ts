import { withAccountConfig } from './accountConfig';
import { getSetting } from './settings';
import type { Env } from '../env';
import { accountName, isAccountId, modelsOf } from './accountLanes';
import type { Finding } from './healthCheck';

/**
 * Cost guards for cloud sessions (RT-0793, owner 2026-11-23). Cache reads dominate the bill (every turn re-reads the
 * whole context), so a session that grows is the cost to watch. Reported by the 30-minute health check, from the usage
 * the sessions push (ai_session_usage, list prices):
 *  - one session over SESSION_CAP_USD in the last day (context kept too long);
 *  - cloud total over DAY_CAP_USD in the last day;
 *  - an account that ran a model it is not enabled for (ROUTINE_MODELS_<n>), e.g. Opus on a Sonnet-only account;
 *  - a lead session that ran on Opus (RT-0861, ADR 0112): the routine model must be Sonnet; Opus only as a routed subagent.
 */
export const SESSION_CAP_USD = 8;
export const DAY_CAP_USD = 250;
/** Runtime override (RT-1000, owner 2026-11-24): settings value {"usd": n, "until": ISO}; past `until` the default applies again. */
export const DAY_CAP_SETTING = 'cloud_day_cap_usd';

export async function dayCapUsd(env: Env, now: number): Promise<number> {
  const raw = await getSetting(env, DAY_CAP_SETTING);
  if (!raw) return DAY_CAP_USD;
  let parsed: { usd?: unknown; until?: unknown };
  try {
    parsed = JSON.parse(raw) as { usd?: unknown; until?: unknown };
  } catch {
    console.warn(JSON.stringify({ event: 'cloud_day_cap_invalid', raw: raw.slice(0, 80) }));
    return DAY_CAP_USD;
  }
  const usd = Number(parsed.usd);
  const until = typeof parsed.until === 'string' ? Date.parse(parsed.until) : NaN;
  if (!Number.isFinite(usd) || usd <= 0 || !Number.isFinite(until) || until <= now) return DAY_CAP_USD;
  return usd;
}

const modelOf = (id: string): string =>
  /opus/i.test(id) ? 'opus' : /sonnet/i.test(id) ? 'sonnet' : /fable/i.test(id) ? 'fable' : /haiku/i.test(id) ? 'haiku' : id;

export interface UsageRow { session_id: string; machine: string; model: string; usd: number }

/** Top account/model by list cost in the window (RT-0882), so the alert says where the money went. */
export function topSpend(rows: UsageRow[], limit = 5): string {
  const by = new Map<string, { usd: number; sessions: Set<string> }>();
  for (const r of rows) {
    const key = `${r.machine}:${modelOf(r.model)}`;
    const cur = by.get(key) ?? { usd: 0, sessions: new Set<string>() };
    cur.usd += Number(r.usd);
    cur.sessions.add(r.session_id);
    by.set(key, cur);
  }
  const top = [...by].sort((a, b) => b[1].usd - a[1].usd).slice(0, limit);
  return `Top account/model: ${top.map(([key, v]) => `${key} $${v.usd.toFixed(0)} (${v.sessions.size} phiên)`).join('; ')}.`;
}

export async function cloudCostFindings(rawEnv: Env, now: number): Promise<Finding[]> {
  const env = await withAccountConfig(rawEnv);
  const since = new Date(now - 86_400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT session_id, machine, model, SUM(list_cost_usd) AS usd FROM ai_session_usage
      WHERE received_at >= ? AND machine LIKE 'cloud-a%' GROUP BY session_id, machine, model`,
  ).bind(since).all<UsageRow>();
  const out: Finding[] = [];
  const total = results.reduce((sum, r) => sum + Number(r.usd), 0);
  const dayCap = await dayCapUsd(env, now);
  if (total > dayCap) {
    out.push({
      key: 'cloud_cost_day', severity: 'medium', fixed: false,
      title: `Cloud tiêu $${total.toFixed(0)} trong 24 giờ (trần $${dayCap}, giá niêm yết)`,
      detail: `${topSpend(results)} Phiên dài hoặc model ngoài cấu hình là nguyên nhân thường gặp.`,
    });
  }
  const perSession = new Map<string, number>();
  for (const r of results) perSession.set(r.session_id, (perSession.get(r.session_id) ?? 0) + Number(r.usd));
  const heavy = [...perSession].filter(([, usd]) => usd > SESSION_CAP_USD).sort((a, b) => b[1] - a[1]);
  if (heavy.length > 0) {
    out.push({
      key: 'cloud_cost_session', severity: 'low', fixed: false,
      title: `${heavy.length} phiên cloud vượt $${SESSION_CAP_USD} trong 24 giờ`,
      detail: `Đắt nhất: ${heavy.slice(0, 3).map(([id, usd]) => `${id.slice(0, 8)} $${usd.toFixed(1)}`).join(', ')}. Ngữ cảnh phình: phiên cần kết thúc sớm hơn (lead.sh giới hạn số lô và thời gian).`,
    });
  }
  const off = new Map<string, { n: number; usd: number }>();
  for (const r of results) {
    const id = /^cloud-a(\d)$/.exec(r.machine)?.[1];
    if (!id || !isAccountId(id)) continue;
    const model = modelOf(r.model);
    if (modelsOf(env, accountName(id)).includes(model)) continue;
    const key = `${accountName(id)}:${model}`;
    const cur = off.get(key) ?? { n: 0, usd: 0 };
    off.set(key, { n: cur.n + 1, usd: cur.usd + Number(r.usd) });
  }
  if (off.size > 0) {
    out.push({
      key: 'cloud_model_off_config', severity: 'low', fixed: false, title: 'Account chạy model ngoài danh sách đã bật',
      detail: `${[...off].map(([key, v]) => `${key} ${v.n} phiên $${v.usd.toFixed(0)}`).join('; ')}. Đổi model của routine hoặc ROUTINE_MODELS_<n>.`,
    });
  }
  const opusLed = opusLedSessions(results);
  if (opusLed.length > 0) {
    const byAccount = new Map<string, { n: number; usd: number }>();
    for (const s of opusLed) {
      const cur = byAccount.get(s.machine) ?? { n: 0, usd: 0 };
      byAccount.set(s.machine, { n: cur.n + 1, usd: cur.usd + s.usd });
    }
    out.push({
      key: 'cloud_lead_opus', severity: 'medium', fixed: false, title: 'Phiên lead cloud chạy Opus thay vì Sonnet',
      detail: `${[...byAccount].map(([m, v]) => `${m} ${v.n} phiên $${v.usd.toFixed(0)}`).join('; ')}. ` +
        'Đặt model của routine về Sonnet; Opus chỉ chạy làm subagent khi route yêu cầu (ADR 0112).',
    });
  }
  return out;
}

/** Sessions led by Opus: Opus used, no Sonnet or Fable at all, over $1. A routed Opus subagent sits inside a Sonnet session. */
export function opusLedSessions(rows: UsageRow[]): { session_id: string; machine: string; usd: number }[] {
  const seen = new Map<string, { machine: string; usd: number; opus: boolean; other: boolean }>();
  for (const r of rows) {
    const cur = seen.get(r.session_id) ?? { machine: r.machine, usd: 0, opus: false, other: false };
    const model = modelOf(r.model);
    cur.usd += Number(r.usd);
    if (model === 'opus') cur.opus = true;
    if (model === 'sonnet' || model === 'fable') cur.other = true;
    seen.set(r.session_id, cur);
  }
  return [...seen].filter(([, v]) => v.opus && !v.other && v.usd >= 1)
    .map(([session_id, v]) => ({ session_id, machine: v.machine, usd: v.usd }));
}
