import { describe, expect, it } from 'vitest';
import { setCloudDispatch } from '../src/services/cloudOff';
import { watcherCheckin } from '../src/services/fleet';
import { checkNoIntake, noIntakeState, recoveryOpen } from '../src/services/noIntake';
import { setSetting } from '../src/services/settings';
import { OWNER, ctxOf, testEnv } from './d1';

/** RT-1335: cloud off past a threshold with no live watcher raises one high alert and opens the unblocker-only path. */
const MIN = 60_000;
const t0 = Date.parse('2026-11-27T00:00:00Z');
const collect = () => { const sent: Array<[string, boolean]> = []; return { sent, send: async (m: string, c: boolean) => { sent.push([m, c]); } }; };

describe('no intake path alert', () => {
  it('stays quiet while cloud is on', async () => {
    const env = testEnv();
    const { sent, send } = collect();
    expect(await checkNoIntake(env, t0 + 99 * MIN, send)).toBe('ok');
    expect(sent).toEqual([]);
  });

  it('alerts once after the default 30 minutes with no watcher, then recovers when one checks in', async () => {
    const env = testEnv();
    await setCloudDispatch(ctxOf(env, OWNER), { off: true, reason: 'owner' }, t0);
    const { sent, send } = collect();
    expect(await checkNoIntake(env, t0 + 29 * MIN, send)).toBe('ok');
    expect(await recoveryOpen(env, t0 + 29 * MIN)).toBe(false);
    expect(await checkNoIntake(env, t0 + 31 * MIN, send)).toBe('alerted');
    expect(await checkNoIntake(env, t0 + 36 * MIN, send)).toBe('silent');
    expect(sent).toHaveLength(1);
    expect(sent[0][1]).toBe(true);
    expect(await recoveryOpen(env, t0 + 36 * MIN)).toBe(true);
    await watcherCheckin(env, { machine: 'imac', free_units: 4 });
    const now = Date.now();
    await env.DB.prepare('UPDATE settings SET updated_at = ? WHERE key = ?').bind(new Date(now - 60 * MIN).toISOString(), 'cloud_dispatch_off').run();
    expect(await checkNoIntake(env, now, send)).toBe('recovered');
    expect(sent[1][1]).toBe(false);
  });

  it('does not alert when a watcher is alive, and the threshold is a setting', async () => {
    const env = testEnv();
    await watcherCheckin(env, { machine: 'imac', free_units: 4 });
    const now = Date.now();
    await setCloudDispatch(ctxOf(env, OWNER), { off: true, reason: 'owner' }, now - 60 * MIN);
    expect((await noIntakeState(env, now)).active).toBe(false);
    const later = now + 20 * MIN; // watcher silent by then
    expect((await noIntakeState(env, later)).active).toBe(true);
    await setSetting(env, 'no_intake_alert_minutes', '120', new Date(now).toISOString());
    expect((await noIntakeState(env, later)).active).toBe(false);
  });
});
