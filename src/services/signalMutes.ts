import { forbidden, invalid, notFound, type Env } from '../env';
import type { Ctx } from './context';
import { normalizeSignal, type ParsedAlert } from './alertHooks';

/**
 * Time-boxed alert mutes (RT-0711). A known condition outside remote reach (a branch machine switched off at the shop)
 * should not re-raise its incident every sweep. A mute names a project, a tenant or branch code, optionally one signal
 * key, a reason and an expiry (at most MAX_MUTE_DAYS). While it lasts, fileAlert logs a matching warning/critical alert
 * (`alert_muted`) and counts it on the mute instead of opening or commenting on an incident. Expiry is checked on every
 * alert, so a mute ends by itself; "end" stops it early. Rows are never deleted, so the history stays readable.
 */

export const MAX_MUTE_DAYS = 30;
const MIN_TENANT = 3;

export interface SignalMute {
  id: number; project_id: string; tenant: string; signal: string; reason: string;
  created_by: string; created_at: string; expires_at: string; ended_at: string; ended_by: string;
  hits: number; last_hit_at: string;
}

const norm = (s: string): string => s.trim().toLowerCase();

// A branch code such as KHO-CN173 or KHO_LDZ: upper-case letters, a - or _ separator, then letters/digits.
const CODE_TOKEN = /(?<![\p{L}\p{N}_-])\p{Lu}{2,}[-_][\p{Lu}\p{N}]+(?:[-_][\p{Lu}\p{N}]+)*(?![\p{L}\p{N}_-])/gu;

/**
 * RT-0783: the evidence text may name the branch while the alert's tenant is the customer and the title names none.
 * The mute then covers the alert only when its code is the one branch code the text mentions, so a multi-branch alert
 * that merely includes the muted branch still opens an incident.
 */
function soleCodeInText(tenant: string, named: RegExp, text: string): boolean {
  if (!named.test(norm(text))) return false;
  // Request codes (RT-0484) quoted in the alert text are not branch codes.
  const codes = new Set((text.match(CODE_TOKEN) ?? []).map(norm).filter((c) => !/^rt-\d+$/.test(c)));
  if (codes.has(tenant)) return codes.size === 1;
  // RT-0773: a mute named by the branch's display name ("Warning Zone 173") covers evidence that names that branch and
  // cites no branch code at all, so an alert about other coded branches is never swallowed.
  return codes.size === 0;
}

/** A mute covers an alert when its tenant is the alert's tenant or appears in its title, and its signal (if any) matches. */
export function muteCovers(mute: Pick<SignalMute, 'tenant' | 'signal'>, alert: ParsedAlert): boolean {
  const tenant = norm(mute.tenant);
  if (tenant.length < MIN_TENANT) return false;
  // Whole-code match only: a mute on KHO-CN173 must not silence KHO-CN1730.
  const escaped = tenant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`(^|[^\\p{L}\\p{N}_-])${escaped}($|[^\\p{L}\\p{N}_-])`, 'u');
  const onTenant = norm(alert.tenant) === tenant || named.test(norm(alert.tenant)) || named.test(norm(alert.title));
  if (!onTenant && !soleCodeInText(tenant, named, alert.text)) return false;
  return !mute.signal || normalizeSignal(alert.signal ?? '') === mute.signal;
}

/** The live mute covering this alert, if any; counts the hit on it. Never throws: a failing lookup files the alert. */
export async function activeMuteFor(env: Env, projectId: string, alert: ParsedAlert, now: number): Promise<SignalMute | null> {
  const at = new Date(now).toISOString();
  try {
    const { results } = await env.DB.prepare(
      `SELECT * FROM signal_mutes WHERE project_id = ? AND ended_at = '' AND expires_at > ? ORDER BY id`,
    ).bind(projectId, at).all<SignalMute>();
    const mute = results.find((m) => muteCovers(m, alert));
    if (!mute) return null;
    // A failing hit count only loses the count; the alert stays muted.
    await env.DB.prepare('UPDATE signal_mutes SET hits = hits + 1, last_hit_at = ? WHERE id = ?').bind(at, mute.id).run()
      .catch((error: unknown) => console.error(JSON.stringify({ event: 'alert_mute_hit_failed', mute: mute.id, error: String(error) })));
    console.info(JSON.stringify({
      event: 'alert_muted', project: projectId, mute: mute.id, tenant: mute.tenant, signal: alert.signal ?? '',
      title: alert.title.slice(0, 200), expires_at: mute.expires_at,
    }));
    return { ...mute, hits: mute.hits + 1, last_hit_at: at };
  } catch (error) {
    console.error(JSON.stringify({ event: 'alert_mute_lookup_failed', project: projectId, error: String(error) }));
    return null;
  }
}

function canMute(ctx: Ctx): void {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
}

export interface MuteInput { project_id: string; tenant: string; signal?: string; reason: string; hours?: number; until?: string }

export async function createMute(ctx: Ctx, input: MuteInput, now = Date.now()): Promise<SignalMute> {
  canMute(ctx);
  const tenant = String(input.tenant ?? '').trim().slice(0, 100);
  const reason = String(input.reason ?? '').trim().slice(0, 500);
  const signal = normalizeSignal(String(input.signal ?? ''));
  if (tenant.length < MIN_TENANT) throw invalid(`tenant (tenant or branch code) needs at least ${MIN_TENANT} characters.`);
  if (!reason) throw invalid('reason is required.');
  const project = await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(input.project_id).first();
  if (!project) throw invalid(`Unknown project ${input.project_id}.`);
  let expires: number;
  if (input.until) {
    expires = Date.parse(input.until);
    if (Number.isNaN(expires)) throw invalid('until must be an ISO date-time.');
  } else {
    const hours = Number(input.hours ?? 24);
    if (!Number.isFinite(hours) || hours <= 0) throw invalid('hours must be a positive number.');
    expires = now + hours * 3600_000;
  }
  if (expires <= now) throw invalid('The mute must end in the future.');
  if (expires > now + MAX_MUTE_DAYS * 86_400_000) throw invalid(`A mute lasts at most ${MAX_MUTE_DAYS} days.`);
  const at = new Date(now).toISOString();
  const row = await ctx.env.DB.prepare(
    `INSERT INTO signal_mutes (project_id, tenant, signal, reason, created_by, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  ).bind(input.project_id, tenant, signal, reason, ctx.actor.name || ctx.actor.id, at, new Date(expires).toISOString()).first<SignalMute>();
  console.info(JSON.stringify({ event: 'alert_mute_created', project: input.project_id, mute: row!.id, tenant, signal, expires_at: row!.expires_at }));
  return row!;
}

export async function endMute(ctx: Ctx, id: number, now = Date.now()): Promise<SignalMute> {
  canMute(ctx);
  const at = new Date(now).toISOString();
  const row = await ctx.env.DB.prepare(
    `UPDATE signal_mutes SET ended_at = ?, ended_by = ? WHERE id = ? AND ended_at = '' RETURNING *`,
  ).bind(at, ctx.actor.name || ctx.actor.id, id).first<SignalMute>();
  if (!row) throw notFound(`No running mute #${id}.`);
  return row;
}

/** Mutes with their state: active, expired or ended; newest first. */
export async function listMutes(ctx: Ctx, projectId: string, includeOld: boolean, now = Date.now()): Promise<(SignalMute & { state: string })[]> {
  canMute(ctx);
  const at = new Date(now).toISOString();
  const { results } = await ctx.env.DB.prepare(
    `SELECT * FROM signal_mutes WHERE (? = '' OR project_id = ?) AND (? = 1 OR (ended_at = '' AND expires_at > ?)) ORDER BY id DESC LIMIT 100`,
  ).bind(projectId, projectId, includeOld ? 1 : 0, at).all<SignalMute>();
  return results.map((m) => ({ ...m, state: m.ended_at ? 'ended' : m.expires_at > at ? 'active' : 'expired' }));
}
