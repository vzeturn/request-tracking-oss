import type { Env } from '../env';
import { CRON_WALL_MS, hubCodeWaiting } from './hubCode';
import { loadEasyTuning } from './hubEasyRuns';
import { hubCodeTick } from './hubCodeTick';
import { getSetting, setSetting } from './settings';

/**
 * RT-1687 (ADR 0175): the hub code lane driven by a Cloudflare Workflow instead of only the 5-minute cron. A drive runs
 * ticks of the lane one after the other, each a Workflow step with its own retries and a 15-minute wall, and ends when
 * nothing waits. Its heartbeat (a setting) tells the cron and the event consumer that a drive is alive: they start none
 * then, and the cron's own hub_code run stays the safety net when no drive is alive or the binding is off.
 */

export const DRIVE_BEAT = 'hub_code_drive_beat';
/** A drive that has not beaten for this long is dead (a step lasts at most ~15 minutes). */
export const ALIVE_MS = 20 * 60_000;
/** Ticks one instance runs before it ends and a later start takes over (keeps the instance history small). */
export const MAX_TICKS = 24;
/** A tick shorter than this did nothing (every candidate held or empty): the drive waits longer before the next one. */
const IDLE_TICK_MS = 20_000;

export async function driveAlive(env: Env, now: number): Promise<boolean> {
  const beat = Date.parse(await getSetting(env, DRIVE_BEAT));
  return Number.isFinite(beat) && now - beat < ALIVE_MS;
}

async function beat(env: Env, now: number): Promise<void> {
  await setSetting(env, DRIVE_BEAT, new Date(now).toISOString(), new Date(now).toISOString());
}

/** 'started' (a new instance), 'alive' (one is working), 'off' (no Workflow binding). A failed start throws. */
export async function startDrive(env: Env, now: number): Promise<'started' | 'alive' | 'off'> {
  if (!env.HUB_DRIVE) return 'off';
  if (await driveAlive(env, now)) return 'alive';
  await beat(env, now);
  await env.HUB_DRIVE.create({ id: `drive-${now}`, params: { startedAt: now } });
  console.info(JSON.stringify({ event: 'hub_code_drive_started', id: `drive-${now}` }));
  return 'started';
}

export interface DriveStep { more: boolean; idle: boolean }

/** One Workflow step: a tick of the lane owned by `owner`, then whether anything is still waiting. */
export async function driveTick(env: Env, owner: string): Promise<DriveStep> {
  const started = Date.now();
  await beat(env, started);
  await hubCodeTick(env, started, started + CRON_WALL_MS, owner);
  const ended = Date.now();
  await beat(env, ended);
  const more = await hubCodeWaiting(env, ended, await loadEasyTuning(env, ended));
  return { more, idle: ended - started < IDLE_TICK_MS };
}
