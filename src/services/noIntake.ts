import type { Env } from '../env';
import { SETTING_CLOUD_OFF, cloudOffState } from './cloudOff';
import { liveMachines, SILENT_MS, type Send } from './fleet';
import { getSetting, setSetting } from './settings';

/**
 * "No intake path" alert (RT-1335). Two ways take approved work: cloud routines (switched off by the owner's
 * `cloud_dispatch_off` setting, ADR 0150) and an iMac watcher (heartbeat via watcher_checkin). When the first is off
 * for longer than a threshold while no watcher is alive, every due schedule is skipped with reason `cloud_off`, and the
 * watcher's own schedule (RT-1312) cannot restart it: a dependency loop. This raises one high alert and opens a narrow
 * recovery path (see `recoveryOpen`).
 *
 * What sets `cloud_off` (dispatcher reading, RT-1335 step 1): only the setting `cloud_dispatch_off`, written by
 * `set_cloud_dispatch` (owner or agent:imac). Nothing sets it automatically: not the cost cap, not no_callback
 * failures (RT-1332), not a broken hub-admin secret (RT-1331).
 *
 * Setting `no_intake_alert_minutes` = minutes cloud must be off with no live watcher before the alert (default 30).
 */
export const SETTING_NO_INTAKE_MINUTES = 'no_intake_alert_minutes';
export const NO_INTAKE_DEFAULT_MINUTES = 30;
const FLAG = 'no_intake_alert';

export async function noIntakeThresholdMinutes(env: Env): Promise<number> {
  const n = Number((await getSetting(env, SETTING_NO_INTAKE_MINUTES)).trim());
  return Number.isFinite(n) && n > 0 && n <= 24 * 60 ? n : NO_INTAKE_DEFAULT_MINUTES;
}

/** True when some watcher is alive: a machine inside LIVE_MS, or (no machine rows yet) the legacy heartbeat. */
export async function watcherAlive(env: Env, now: number): Promise<boolean> {
  if ((await liveMachines(env, now)).length > 0) return true;
  const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM machines').first<{ n: number }>();
  if ((rows?.n ?? 0) > 0) return false;
  const seen = await getSetting(env, 'watcher_seen_at');
  return Boolean(seen) && now - Date.parse(seen) <= SILENT_MS;
}

export interface NoIntake { active: boolean; offMinutes: number; threshold: number }

export async function noIntakeState(env: Env, now = Date.now()): Promise<NoIntake> {
  const threshold = await noIntakeThresholdMinutes(env);
  const state = await cloudOffState(env, now);
  if (!state.off) return { active: false, offMinutes: 0, threshold };
  const since = await env.DB.prepare('SELECT updated_at FROM settings WHERE key = ?').bind(SETTING_CLOUD_OFF).first<string>('updated_at');
  const offMinutes = since ? Math.max(0, Math.floor((now - Date.parse(since)) / 60_000)) : 0;
  if (offMinutes < threshold) return { active: false, offMinutes, threshold };
  return { active: !(await watcherAlive(env, now)), offMinutes, threshold };
}

/**
 * Cron job: one high alert when the state turns active, one note when it clears. Returns the state for the caller/tests.
 */
export async function checkNoIntake(env: Env, now: number, send: Send): Promise<'ok' | 'alerted' | 'silent' | 'recovered'> {
  const state = await noIntakeState(env, now);
  const at = new Date(now).toISOString();
  if (state.active) {
    if (!(await setSetting(env, FLAG, '1', at))) return 'silent';
    await send(
      `🚨 **Không có đường nhận việc.** Cloud đã tắt nhận việc ${state.offMinutes} phút (ngưỡng ${state.threshold}) và không watcher iMac nào điểm danh, nên mọi lịch đến hạn bị bỏ qua (cloud_off). ` +
      'Mở lại watcher iMac, hoặc bật lại cloud (set_cloud_dispatch off=false). Trong lúc này chỉ việc đánh dấu "Gỡ chặn" (ví dụ lịch của watcher, RT-1312) được đánh thức qua cloud.', true,
    );
    return 'alerted';
  }
  if ((await getSetting(env, FLAG)) === '1' && await setSetting(env, FLAG, '', at)) {
    await send('✅ Đã có đường nhận việc trở lại (watcher điểm danh hoặc cloud bật).', false);
    return 'recovered';
  }
  return 'ok';
}

/**
 * RT-1329: cloud is off and no watcher is alive: no session of either kind would take a due unblocker or an incident,
 * so the standby round wakes the cloud for exactly those at once (no waiting for the alert threshold).
 */
export async function intakeGap(env: Env, now: number): Promise<boolean> {
  return (await cloudOffState(env, now)).off && !(await watcherAlive(env, now));
}

/**
 * RT-1329: the source of the cloud_off flag and whether a watcher is alive to honour "watcher iMac làm", for the skip
 * reason of a due request. Empty when cloud is on.
 */
export async function cloudOffNote(env: Env, now: number): Promise<string> {
  const state = await cloudOffState(env, now);
  if (!state.off) return '';
  const since = await env.DB.prepare('SELECT updated_at FROM settings WHERE key = ?').bind(SETTING_CLOUD_OFF).first<string>('updated_at');
  const source = `nguồn: setting ${SETTING_CLOUD_OFF}${since ? ` đặt lúc ${since}` : ''}${state.until ? `, đến ${state.until}` : ', đến khi bật lại'}${state.reason ? `, lý do "${state.reason}"` : ''}`;
  const watcher = (await watcherAlive(env, now)) ? 'watcher iMac còn điểm danh' : 'KHÔNG có watcher iMac nào điểm danh (cảnh báo mức cao)';
  return `${source}; ${watcher}`;
}

/** The alert is standing: the standby round may wake the cloud for unblockers only, so the watcher can be restarted. */
export async function recoveryOpen(env: Env, now: number): Promise<boolean> {
  return (await noIntakeState(env, now)).active;
}
