import type { Actor, Env } from '../env';
import type { Ctx } from './context';
import { DEFAULT_TUNING, loadTuning, type DispatchTuning } from './dispatchTuning';
import { logWork } from './work';

/**
 * Shared pieces of the hub's easy lane (RT-1512, ADR 0160): its actor, its claim, its audit table hub_easy_runs and the
 * effective tuning. The lane itself is in hubEasy.ts (alerts, acceptance re-runs, cron) and hubEasyGrant.ts (grants).
 */

export type EasyClass = 'grant' | 'alert_quiet' | 'accept_rerun';
/** Opt-in class 'code' (RT-1523, ADR 0163) is audited in hub_code_jobs, not here (hubCode.ts). */
export type EasyState = 'running' | 'queued' | 'done' | 'handed_off' | 'skipped' | 'failed';

export const HUB_EASY_ACTOR: Actor = { kind: 'agent', id: 'system:hub-easy', name: 'Trợ lý vận hành (hub tự xử lý)', source: 'mcp' };
/** The same holder as the ops agent (OPS_HOLDER): every watcher already leaves a request held by it alone. */
export const HUB_HOLDER = 'hub-ops';
const LEASE_MS = 30 * 60_000;

export const easyCtx = (env: Env): Ctx => ({ env, actor: HUB_EASY_ACTOR, defer: () => undefined });

export interface EasyTuning {
  classes: ReadonlySet<string>; quietHours: number; sources: ReadonlySet<string>; holdMinutes: number; retries: number; rerunMinutes: number;
  codeProjects: readonly string[];
}

/** The hub_easy_* knobs of dispatch_tuning; past hub_easy_until the defaults apply again. */
export function easyTuning(tuning: DispatchTuning, now: number): EasyTuning {
  const until = tuning.hub_easy_until;
  const t = until !== '' && Date.parse(until) <= now ? DEFAULT_TUNING : tuning;
  return {
    classes: new Set(t.hub_easy_classes), quietHours: t.hub_easy_alert_quiet_hours, sources: new Set(t.hub_easy_alert_sources),
    holdMinutes: t.hub_easy_hold_minutes, retries: t.hub_easy_accept_retries, rerunMinutes: t.hub_easy_rerun_minutes,
    codeProjects: t.hub_code_projects,
  };
}

export const loadEasyTuning = async (env: Env, now: number): Promise<EasyTuning> => easyTuning(await loadTuning(env), now);

/** Opens one audit row; null when this request, class and round already has one (one attempt per round). */
export async function beginRun(env: Env, requestId: number, cls: EasyClass, roundKey: string, at: string, state: EasyState = 'running'): Promise<number | null> {
  const run = await env.DB.prepare(
    'INSERT INTO hub_easy_runs (request_id, class, round_key, state, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (request_id, class, round_key) DO NOTHING',
  ).bind(requestId, cls, roundKey, state, at).run();
  return run.meta.changes ? Number(run.meta.last_row_id) : null;
}

export async function endRun(env: Env, runId: number, state: EasyState, reason: string, detail = ''): Promise<void> {
  await env.DB.prepare('UPDATE hub_easy_runs SET state = ?, reason = ?, detail = ?, finished_at = ? WHERE id = ?')
    .bind(state, reason.slice(0, 200), detail.slice(0, 2000), new Date().toISOString(), runId).run();
  console.info(JSON.stringify({ event: 'hub_easy_run', run: runId, state, reason: reason.slice(0, 200) }));
}

/** Takes the request for the hub unless someone else holds a live claim; false when it is taken. */
export async function claimForHub(env: Env, id: number, now: number): Promise<boolean> {
  const at = new Date(now).toISOString();
  const run = await env.DB.prepare(
    "UPDATE requests SET claimed_by = ?, claim_until = ?, claim_account = '' WHERE id = ? AND (claimed_by = '' OR claimed_by = ? OR claim_until <= ?)",
  ).bind(HUB_HOLDER, new Date(now + LEASE_MS).toISOString(), id, HUB_HOLDER, at).run();
  return Boolean(run.meta.changes);
}

export async function releaseHub(env: Env, id: number): Promise<void> {
  await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by = ?").bind(id, HUB_HOLDER).run();
}

/** The deliver proof gate wants a work log: the hub's own minutes, never billed (admin upkeep, amount 0). */
export async function logHubWork(ctx: Ctx, id: number, projectId: string, description: string): Promise<void> {
  await logWork(ctx, { request_id: id, project_id: projectId, kind: 'labor', hours: 0.1, amount_vnd: 0, description: description.slice(0, 500) });
}

/** "2026-11-28 18:00 GMT+7" for owner-facing text. */
export const vnTime = (iso: string): string =>
  `${new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ')} GMT+7`;
