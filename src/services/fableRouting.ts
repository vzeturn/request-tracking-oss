import type { Ctx } from './context';
import { forbidden, invalid, type Env } from '../env';
import { getSetting, setSetting } from './settings';
import type { WorkRoute, WorkTier } from './workRouting';

/**
 * RT-1301 (owner 2026-11-26): only critical work must use Fable, and Fable runs on the iMac only (the cloud never runs
 * it, see fableImac.ts). Runtime setting route.fable_tiers = {"tiers":["critical"],"until":"<ISO>"}; empty, unreadable
 * or past its until = the default (critical). {"tiers":[]} with a live until turns it off until then. Replaces the
 * RT-1300 rule that also sent standard and hard work to Fable.
 */
export const SETTING_FABLE_TIERS = 'route.fable_tiers';
const PROMOTABLE: readonly WorkTier[] = ['critical'];
export const DEFAULT_FABLE_TIERS: readonly WorkTier[] = ['critical'];
const MAX_HOURS = 24 * 14;

export interface FableTiers { tiers: WorkTier[]; until: string | null }

const byDefault = (): FableTiers => ({ tiers: [...DEFAULT_FABLE_TIERS], until: null });

/** Parses the stored value; anything empty, unreadable or expired is the default. Tiers other than critical are dropped. */
export function parseFableTiers(raw: string, now: number): FableTiers {
  if (!raw) return byDefault();
  try {
    const v = JSON.parse(raw) as { tiers?: unknown; until?: unknown };
    const until = typeof v.until === 'string' ? v.until : null;
    if (!until || !(Date.parse(until) > now)) return byDefault();
    const tiers = Array.isArray(v.tiers) ? v.tiers.filter((t): t is WorkTier => PROMOTABLE.includes(t as WorkTier)) : [];
    return { tiers, until };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'fable_tiers_unreadable', error: String(error) }));
    return byDefault();
  }
}

export async function fableTiers(env: Env, now = Date.now()): Promise<WorkTier[]> {
  return parseFableTiers(await getSetting(env, SETTING_FABLE_TIERS), now).tiers;
}

/** A rule route whose tier must use Fable becomes Fable build + Fable review (no lead coding). */
export function promoteToFable(route: WorkRoute, tiers: readonly WorkTier[], frontierOk: boolean): WorkRoute {
  if (!frontierOk || !tiers.includes(route.tier)) return route;
  return { tier: 'frontier', model: 'fable', effort: 'high', reviewer: 'fable', lead_may_do: false,
    reason: `${route.reason}; ${route.tier} work must use Fable, on the iMac (${SETTING_FABLE_TIERS}, RT-1301)` };
}

/** Owner (or the iMac AI on the owner's word): read, set back to critical for some hours, or turn off for some hours. */
export async function setFableRouting(ctx: Ctx, input: { tiers?: unknown; hours?: unknown; off?: unknown }, now = Date.now()): Promise<FableTiers> {
  const writes = input.off !== undefined || input.tiers !== undefined;
  if (writes && ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) đổi được.');
  if (writes) {
    const off = input.off === true;
    const tiers = off ? [] : Array.isArray(input.tiers) ? input.tiers : String(input.tiers ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!off && (tiers.length === 0 || tiers.some((t) => !PROMOTABLE.includes(t as WorkTier)))) throw invalid('tiers: chỉ critical (RT-1301).');
    const hours = input.hours === undefined ? 72 : Number(input.hours);
    if (!Number.isFinite(hours) || hours < 1 || hours > MAX_HOURS) throw invalid(`hours: 1 đến ${MAX_HOURS}.`);
    const value = JSON.stringify({ tiers: [...new Set(tiers)], until: new Date(now + hours * 3_600_000).toISOString() });
    await setSetting(ctx.env, SETTING_FABLE_TIERS, value, new Date(now).toISOString());
    console.warn(JSON.stringify({ event: 'fable_tiers_changed', by: ctx.actor.id, tiers, hours, off }));
  }
  return parseFableTiers(await getSetting(ctx.env, SETTING_FABLE_TIERS), now);
}
