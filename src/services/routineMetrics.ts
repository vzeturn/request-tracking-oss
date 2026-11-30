import type { Env } from '../env';
import { ACCOUNT_IDS, accountName, isLean } from './accountLanes';
import { leanSinceKey, withAccountConfig } from './accountConfig';
import { CLOUD_MACHINE } from './cloudAiUsage';
import { getSetting } from './settings';

/**
 * Cost of cloud routine sessions per account (RT-0858): what a session and a delivered request cost, measured from the
 * transcripts the sessions push (ai_session_usage, machine cloud-a<N>) and the requests they were handed
 * (ai_session_requests). The lean pilot is judged here: an account with `lean` on is compared with itself before the
 * switch (same length window) and with the other accounts over the same days.
 */

export interface PeriodMetrics {
  from: string; to: string;
  /** Lead sessions: sessions that used a non-Haiku model. Haiku-only transcripts are side runs (RT-0861), not sessions. */
  sessions: number;
  /** Haiku-only transcripts (title/classifier side runs): their cost counts, they are not sessions. */
  side_runs: number;
  /** Lead sessions tied to no request (woke and found nothing, or never reported one). */
  idle_sessions: number;
  requests: number; delivered: number;
  cost_usd: number; tokens: number; cost_per_session_usd: number | null; cost_per_delivered_usd: number | null;
  tokens_per_session: number | null;
  /** List cost per model family (opus, sonnet, haiku, fable). */
  cost_by_model: Record<string, number>;
}

const DAY_MS = 86_400_000;
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const round = (n: number, digits = 4): number => Math.round(n * 10 ** digits) / 10 ** digits;
const family = (model: string): string =>
  /opus/i.test(model) ? 'opus' : /sonnet/i.test(model) ? 'sonnet' : /haiku/i.test(model) ? 'haiku' : /fable/i.test(model) ? 'fable' : 'other';

interface SessionRow { session_id: string; lead: number; linked: number }

/** Sessions, requests and cost of one cloud machine over the calendar days [from, to). */
export async function periodMetrics(env: Env, machine: string, from: string, to: string): Promise<PeriodMetrics> {
  const { results: models } = await env.DB.prepare(
    `SELECT model, COALESCE(SUM(list_cost_usd), 0) AS cost,
       COALESCE(SUM(input_tokens + cache_read + cache_write_5m + cache_write_1h + output_tokens), 0) AS tokens
     FROM ai_session_usage WHERE machine = ?1 AND day >= ?2 AND day < ?3 GROUP BY model`,
  ).bind(machine, from, to).all<{ model: string; cost: number; tokens: number }>();
  const { results: sessions } = await env.DB.prepare(
    `SELECT u.session_id, MAX(u.model NOT LIKE '%haiku%') AS lead,
       EXISTS (SELECT 1 FROM ai_session_requests sr WHERE sr.session_id = u.session_id) AS linked
     FROM ai_session_usage u WHERE u.machine = ?1 AND u.day >= ?2 AND u.day < ?3 GROUP BY u.session_id`,
  ).bind(machine, from, to).all<SessionRow>();
  const handed = await env.DB.prepare(
    `SELECT COUNT(DISTINCT q.id) AS requests,
       COUNT(DISTINCT CASE WHEN q.status IN ('delivered', 'accepted', 'done') THEN q.id END) AS delivered
     FROM ai_session_requests sr JOIN requests q ON q.id = sr.request_id
     WHERE sr.session_id IN (SELECT DISTINCT session_id FROM ai_session_usage WHERE machine = ?1 AND day >= ?2 AND day < ?3)`,
  ).bind(machine, from, to).first<{ requests: number; delivered: number }>();
  const byModel: Record<string, number> = {};
  let cost = 0;
  let tokens = 0;
  for (const m of models) {
    const f = family(m.model);
    byModel[f] = round((byModel[f] ?? 0) + Number(m.cost));
    cost += Number(m.cost);
    tokens += Number(m.tokens);
  }
  const leads = sessions.filter((s) => Number(s.lead) === 1);
  const lead = leads.length;
  const delivered = Number(handed?.delivered ?? 0);
  return {
    from, to, sessions: lead, side_runs: sessions.length - lead, idle_sessions: leads.filter((s) => !Number(s.linked)).length,
    requests: Number(handed?.requests ?? 0), delivered, cost_usd: round(cost), tokens,
    cost_per_session_usd: lead ? round(cost / lead) : null,
    cost_per_delivered_usd: delivered ? round(cost / delivered) : null,
    tokens_per_session: lead ? Math.round(tokens / lead) : null,
    cost_by_model: byModel,
  };
}

/** Per account: the last `days` days, and for a lean account the same-length windows before and after the switch. */
export async function routineMetrics(rawEnv: Env, input: { days?: number } = {}, now = Date.now()): Promise<Record<string, unknown>> {
  const env = await withAccountConfig(rawEnv);
  const days = Math.max(1, Math.min(60, Math.floor(Number(input.days ?? 7)) || 7));
  const to = day(now + DAY_MS); // today included
  const from = day(now - (days - 1) * DAY_MS);
  const accounts: Record<string, unknown> = {};
  const windows: PeriodMetrics[] = [];
  for (const id of ACCOUNT_IDS) {
    const name = accountName(id);
    const machine = CLOUD_MACHINE[name];
    const lean = isLean(env, name);
    const since = await getSetting(env, leanSinceKey(name));
    const window = await periodMetrics(env, machine, from, to);
    windows.push(window);
    const row: Record<string, unknown> = { lean, ...(since ? { lean_since: since } : {}), window };
    if (since) {
      const start = Date.parse(since);
      const span = Math.max(DAY_MS, now - start);
      row.before_lean = await periodMetrics(env, machine, day(start - span), day(start));
      row.since_lean = await periodMetrics(env, machine, day(start), to);
    }
    accounts[name] = row;
  }
  return {
    days, accounts, cloud: cloudTotal(windows),
    note: 'cost_usd = API list price of the tokens the sessions pushed (not the subscription bill); ' +
      'cost_per_delivered_usd counts requests now delivered/accepted/done among those the sessions were handed; ' +
      'sessions = lead sessions (a non-Haiku model), side_runs = Haiku-only side transcripts (RT-0861).',
  };
}

/** All accounts together over the same window. Requests handed to two accounts count once per account. */
function cloudTotal(windows: PeriodMetrics[]): Record<string, unknown> {
  const sum = (k: 'sessions' | 'side_runs' | 'idle_sessions' | 'delivered' | 'cost_usd'): number =>
    windows.reduce((n, w) => n + Number(w[k]), 0);
  const byModel: Record<string, number> = {};
  for (const w of windows) for (const [m, c] of Object.entries(w.cost_by_model)) byModel[m] = round((byModel[m] ?? 0) + c);
  const cost = round(sum('cost_usd'));
  const delivered = sum('delivered');
  return {
    sessions: sum('sessions'), side_runs: sum('side_runs'), idle_sessions: sum('idle_sessions'), delivered, cost_usd: cost,
    cost_per_delivered_usd: delivered ? round(cost / delivered) : null, cost_by_model: byModel,
  };
}
