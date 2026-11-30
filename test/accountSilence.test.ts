import { describe, expect, it } from 'vitest';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FIRE_GAP_MS, fireStandby } from '../src/services/cloudDispatch';
import { ACCOUNT_COOLDOWN_MS } from '../src/services/accountLanes';
import { coolSilentAccounts, noteWake, SILENT_MS } from '../src/services/accountSilence';
import { askSilentAccounts } from '../src/services/measureProbe';
import { handleDispatch } from '../src/mcp/dispatch';
import { FEATURE, OWNER, ctxOf, testEnv , approveIfPending } from './d1';

describe('silent account log (RT-1304)', () => {
  it('cooling a silent account writes one hub session_logs row naming the unanswered wake', async () => {
    const base = testEnv();
    const env = { ...base, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one' } as typeof base;
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const t0 = Date.parse('2026-11-26T08:00:00Z');
      await noteWake(env, 'account-1', t0);
      expect(await coolSilentAccounts(env, t0 + SILENT_MS + 1000)).toEqual(['account-1']);
    } finally {
      console.warn = warn;
    }
    const rows = await env.DB.prepare('SELECT account, source, outcome, signals, summary FROM session_logs').all<Record<string, string>>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]).toMatchObject({ account: 'account-1', source: 'hub', outcome: 'silent' });
    expect(JSON.parse(rows.results[0]?.signals ?? '[]')[0]).toMatchObject({ kind: 'no_callback', subject: 'mcp_dispatch' });
    expect(rows.results[0]?.summary).toContain('2026-11-26T08:00:00.000Z');
  });

  // RT-1332: all five no_callback rows of 2026-11-26 were hourly measure probes to the general routine, which the log
  // did not say; the signal now names the kind of the oldest unanswered wake so the filed request points at the routine.
  const silentRow = async (env: ReturnType<typeof testEnv>, wake: (t0: number) => Promise<unknown>): Promise<{ detail: string; summary: string }> => {
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const t0 = Date.parse('2026-11-26T08:45:33Z');
      await wake(t0);
      expect(await coolSilentAccounts(env, t0 + SILENT_MS + 1000)).toEqual(['account-1']);
    } finally {
      console.warn = warn;
    }
    const row = await env.DB.prepare('SELECT signals, summary FROM session_logs').first<{ signals: string; summary: string }>();
    return { detail: String(JSON.parse(row?.signals ?? '[]')[0]?.detail ?? ''), summary: row?.summary ?? '' };
  };
  const routineEnv = () => {
    const base = testEnv();
    return { ...base, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one' } as typeof base;
  };

  it('names an unanswered measure probe as such and points at the general routine', async () => {
    const env = routineEnv();
    await env.DB.prepare("UPDATE settings SET value = 'on' WHERE key = 'measure_gate'").run(); // the test env turns it off
    const { detail, summary } = await silentRow(env, async (t0) => {
      expect(await askSilentAccounts(env, t0, async () => ({ ok: true }))).toEqual(['account-1']);
    });
    expect(detail).toMatch(/^measure_probe wake at 2026-11-26T08:45:33.000Z unanswered for 15 min/);
    expect(detail).toContain('no limits push or dispatch call reached the hub');
    expect(summary).toContain('measure probe');
    expect(summary).toContain('routine-prompt.txt');
  });

  it('names a work wake as such', async () => {
    const env = routineEnv();
    const { detail } = await silentRow(env, (t0) => noteWake(env, 'account-1', t0, 'work'));
    expect(detail).toMatch(/^work wake at 2026-11-26T08:45:33.000Z unanswered for 15 min/);
  });

  it('keeps the kind of the oldest unanswered wake', async () => {
    const env = routineEnv();
    const { detail } = await silentRow(env, async (t0) => {
      await noteWake(env, 'account-1', t0, 'measure_probe');
      await noteWake(env, 'account-1', t0 + 60_000, 'work');
    });
    expect(detail).toMatch(/^measure_probe wake at 2026-11-26T08:45:33.000Z/);
  });
});

/** Owner 2026-11-21: an account out of usage still answers the wake with 200; its sessions never ask for work. */
describe('silent account', () => {
  it('stops waking an account whose sessions never answer, probes it once later, and resumes when one answers', async () => {
    const base = testEnv({ CLOUD_DISPATCH_TOKEN: 'd1', CLOUD_DISPATCH_TOKEN_2: 'd2', FILE_LINK_SECRET: 'test-secret' } as never);
    const env = {
      ...base, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one',
      ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two',
    } as typeof base;
    await env.DB.prepare("UPDATE projects SET github = 'example-org/x'").run();
    // Both lanes have work: pad-order is Acme's (account 1), site-backup is SR's (account 2).
    for (const [project_id, title] of [['pad-order', 'Việc 1'], ['site-backup', 'Việc 2'], ['site-backup', 'Việc 3']] as const) {
      const made = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id, title });
      await approveIfPending(ctxOf(env, OWNER), made.id);
    }
    const urls: string[] = [];
    const fetcher = (async (url: string) => { urls.push(url); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    const round = async (at: number): Promise<string[]> => {
      urls.length = 0;
      await env.DB.prepare("DELETE FROM settings WHERE key = 'standby_fired_at'").run();
      await fireStandby(env, at, fetcher);
      return [...urls];
    };
    const seen = (token: string) => handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    }), () => undefined);

    const t0 = Date.now();
    expect((await round(t0)).some((u) => u.endsWith('fire-2'))).toBe(true);
    // Account 1's sessions answer, account 2's never do: past SILENT_MS account 2 is no longer woken.
    await seen('d1');
    const later = t0 + SILENT_MS + FIRE_GAP_MS;
    expect((await round(later)).some((u) => u.endsWith('fire-2'))).toBe(false);
    expect((await env.DB.prepare("SELECT value FROM settings WHERE key = 'standby_cooldown_account-2'").first<string>('value'))).toBeTruthy();

    // After the cool-down: one probe wake, then nothing while it is unanswered.
    const after = later + ACCOUNT_COOLDOWN_MS + FIRE_GAP_MS;
    expect((await round(after)).filter((u) => u.endsWith('fire-2'))).toHaveLength(1);
    expect((await round(after + FIRE_GAP_MS + 1000)).filter((u) => u.endsWith('fire-2'))).toHaveLength(0);
    // A session of account 2 answers: its full share comes back.
    await seen('d2');
    expect((await env.DB.prepare("SELECT value FROM settings WHERE key = 'standby_suspect_account-2'").first<string>('value'))).toBe('');
  });
});

/** RT-1332: a session that reports a failed preflight reached the hub; it must not be cooled down as silent. */
describe('any authenticated call counts as seen (RT-1332)', () => {
  it('a preflight report clears the unanswered wake, so the account is not cooled as silent', async () => {
    const base = testEnv({ CLOUD_DISPATCH_TOKEN: 'd1', FILE_LINK_SECRET: 'test-secret' } as never);
    const env = { ...base, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one' } as typeof base;
    const t0 = Date.now();
    await noteWake(env, 'account-1', t0);
    const res = await handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer d1' }, body: JSON.stringify({ mode: 'preflight', ok: false, missing: ['KEY_X'] }),
    }), () => undefined);
    expect(res.status).toBe(200);
    expect(await coolSilentAccounts(env, t0 + SILENT_MS + 1000)).toEqual([]);
  });
});
