import type { Ctx } from './context';
import { forbidden, invalid, type Env } from '../env';
import { getSetting, setSetting } from './settings';

/**
 * Cloud dispatch off switch (RT-1312, ADR 0150). While it is on, the hub wakes no cloud routine (standby round, event
 * wake, roadmap sync, canary), answers a cloud session's ask with a gated idle so it ends after its batch, and no longer
 * keeps work cloud-first: every request is claimable by the iMac watcher. The cloud code stays; clearing the setting
 * (or its `until` passing) brings back today's behaviour.
 *
 * Setting `cloud_dispatch_off` = JSON `{"off": true, "until": "<ISO or empty>", "reason": "..."}`. Empty, unreadable,
 * `off` not true or `until` in the past: cloud on. An empty `until` keeps it off until the setting is cleared.
 */
export const SETTING_CLOUD_OFF = 'cloud_dispatch_off';
const MAX_HOURS = 24 * 90;

export interface CloudOffState { off: boolean; until: string; reason: string }
const CLOUD_ON: CloudOffState = { off: false, until: '', reason: '' };

export function parseCloudOff(raw: string, now: number): CloudOffState {
  if (!raw.trim()) return CLOUD_ON;
  try {
    const value = JSON.parse(raw) as { off?: unknown; until?: unknown; reason?: unknown } | null;
    if (value?.off !== true) return CLOUD_ON;
    const until = typeof value.until === 'string' ? value.until.trim() : '';
    if (until && !(Date.parse(until) > now)) return CLOUD_ON; // expired (or an unreadable time): back on
    return { off: true, until, reason: typeof value.reason === 'string' ? value.reason : '' };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'cloud_dispatch_off_unreadable', error: String(error) }));
    return CLOUD_ON;
  }
}

export async function cloudOffState(env: Env, now = Date.now()): Promise<CloudOffState> {
  return parseCloudOff(await getSetting(env, SETTING_CLOUD_OFF), now);
}

export async function cloudOff(env: Env, now = Date.now()): Promise<boolean> {
  return (await cloudOffState(env, now)).off;
}

/** One structured line for each wake the switch skipped, so a due request nobody in the cloud took is explained. */
export function logCloudOffSkip(where: string, detail: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ event: 'cloud_dispatch_off_skip', where, ...detail }));
}

/** The one line runtime_status shows. */
export function cloudOffLine(state: CloudOffState): string {
  if (!state.off) return 'Cloud nhận việc: bật';
  const until = state.until ? `đến ${state.until}` : 'đến khi bật lại';
  return `Cloud nhận việc: TẮT ${until}${state.reason ? ` (${state.reason})` : ''}; mọi yêu cầu do watcher iMac làm (RT-1312)`;
}

export const CLOUD_OFF_IDLE = 'Cloud tạm tắt nhận việc (RT-1312): mọi yêu cầu do watcher iMac làm; phiên này kết thúc sau lô đang làm.';

/** Owner (or the iMac AI on the owner's word): read, turn cloud dispatch off (optionally for some hours) or back on. */
export async function setCloudDispatch(
  ctx: Ctx, input: { off?: unknown; hours?: unknown; reason?: unknown }, now = Date.now(),
): Promise<CloudOffState & { line: string }> {
  if (input.off !== undefined) {
    if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) đổi được.');
    if (typeof input.off !== 'boolean') throw invalid('off: true hoặc false.');
    const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 200) : '';
    let value = '';
    if (input.off) {
      if (!reason) throw invalid('reason: cần lý do khi tắt cloud.');
      let until = '';
      if (input.hours !== undefined) {
        const hours = Number(input.hours);
        if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_HOURS) throw invalid(`hours: lớn hơn 0, tối đa ${MAX_HOURS}.`);
        until = new Date(now + hours * 3_600_000).toISOString();
      }
      value = JSON.stringify({ off: true, until, reason });
    }
    await setSetting(ctx.env, SETTING_CLOUD_OFF, value, new Date(now).toISOString());
    console.warn(JSON.stringify({ event: 'cloud_dispatch_off_changed', by: ctx.actor.id, off: input.off, hours: input.hours ?? null, reason }));
  }
  const state = await cloudOffState(ctx.env, now);
  return { ...state, line: cloudOffLine(state) };
}
