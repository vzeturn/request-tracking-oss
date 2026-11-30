import { describe, expect, it } from 'vitest';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { setSetting } from '../src/services/settings';
import {
  DEFAULT_GRACE_MINUTES, SOAK_FAILED_EVENT, SOAK_PASSED_EVENT, SOAK_SETTING, SOAK_STARTED_EVENT,
  parseSoak, reportSoak, runSoakSweep, soakDetail, soakRule, soakUntilOf,
} from '../src/services/soakCheck';
import type { Env } from '../src/env';
import { AGENT, FEATURE, PARTNER, ctxOf, testEnv } from './d1';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-28T10:00:00.000Z');
const on = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ on: true, until: new Date(Date.now() + 30 * 86_400_000).toISOString(), ...extra });
const CHECK = 'Gate soak 2 giờ của dl-agent 1.3.74; phiên phát hành báo report_soak.';

describe('soakRule (RT-1531)', () => {
  it('is off by default, for a bad value, without "on": true and without or past its expiry', () => {
    for (const raw of ['', 'on', '[]', '{"on":"true","until":"2026-12-31T00:00:00Z"}', '{"on":true}', '{"on":true,"until":"soon"}',
      '{"on":true,"until":"2026-11-28T09:59:59Z"}', '{"on":false,"until":"2026-12-31T00:00:00Z"}']) {
      expect(soakRule(raw, NOW).on, raw).toBe(false);
    }
  });

  it('is on until its expiry, with grace and max hours bounded to their defaults', () => {
    const rule = soakRule('{"on":true,"until":"2026-12-31T16:59:59Z","grace_minutes":30,"max_hours":6}', NOW);
    expect(rule).toEqual({ on: true, until: '2026-12-31T16:59:59Z', graceMinutes: 30, maxHours: 6 });
    const odd = soakRule('{"on":true,"until":"2026-12-31T16:59:59Z","grace_minutes":1,"max_hours":99}', NOW);
    expect([odd.graceMinutes, odd.maxHours]).toEqual([DEFAULT_GRACE_MINUTES, 24]);
  });
});

describe('parseSoak', () => {
  const rule = soakRule('{"on":true,"until":"2026-12-31T00:00:00Z","max_hours":6}', NOW);
  const at = (ms: number): string => new Date(NOW + ms).toISOString();

  it('is null for a deliver without a soak, and refused while the rule is off', () => {
    expect(parseSoak({}, rule, NOW)).toBeNull();
    expect(() => parseSoak({ soak_until: at(2 * HOUR), soak_check: CHECK }, soakRule('', NOW), NOW)).toThrow(/đang tắt/);
  });

  it('checks the end time and the description, and normalises the end to UTC', () => {
    expect(() => parseSoak({ soak_check: CHECK }, rule, NOW)).toThrow(/ISO/);
    expect(() => parseSoak({ soak_until: 'in two hours', soak_check: CHECK }, rule, NOW)).toThrow(/ISO/);
    expect(() => parseSoak({ soak_until: at(60_000), soak_check: CHECK }, rule, NOW)).toThrow(/5 phút/);
    expect(() => parseSoak({ soak_until: at(7 * HOUR), soak_check: CHECK }, rule, NOW)).toThrow(/6 giờ/);
    expect(() => parseSoak({ soak_until: at(2 * HOUR), soak_check: 'gate' }, rule, NOW)).toThrow(/soak_check/);
    expect(parseSoak({ soak_until: '2026-11-28T19:00:00+07:00', soak_check: ` ${CHECK} ` }, rule, NOW))
      .toEqual({ until: '2026-11-28T12:00:00.000Z', check: CHECK });
  });

  it('writes an event detail the sweep reads the end back from', () => {
    expect(soakUntilOf(soakDetail({ until: '2026-11-28T12:00:00.000Z', check: CHECK }))).toBe('2026-11-28T12:00:00.000Z');
    expect(soakUntilOf('Gate soak đang chạy')).toBe('');
  });
});

async function delivered(env: Env, soak: boolean): Promise<number> {
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, FEATURE, { ownerDirect: true });
  await act(agent, made.id, 'start');
  await act(agent, made.id, 'deliver', {
    solution: 'Phát hành dl-agent 1.3.74 có pms-audit.', result: 'Code đã live, gate soak đang chạy.',
    ...(soak ? { soak_until: new Date(Date.now() + 2 * HOUR).toISOString(), soak_check: CHECK } : {}),
  });
  return made.id;
}

const row = (env: Env, id: number) => env.DB.prepare('SELECT status, closed_at, delivered_at FROM requests WHERE id = ?').bind(id)
  .first<{ status: string; closed_at: string | null; delivered_at: string }>();
const kinds = async (env: Env, id: number): Promise<string[]> =>
  (await env.DB.prepare('SELECT kind FROM events WHERE request_id = ? ORDER BY id').bind(id).all<{ kind: string }>()).results.map((e) => e.kind);

describe('deliver with a soak', () => {
  it('is refused while the setting is off and leaves the request untouched', async () => {
    const env = testEnv();
    await expect(delivered(env, true)).rejects.toThrow(/đang tắt/);
    const id = (await env.DB.prepare('SELECT MAX(id) AS id FROM requests').first<{ id: number }>())!.id;
    expect((await row(env, id))?.status).toBe('in_progress');
    expect(await kinds(env, id)).not.toContain(SOAK_STARTED_EVENT);
  });

  it('hands over at once and records the soak with the delivery', async () => {
    const env = testEnv();
    await setSetting(env, SOAK_SETTING, on(), new Date().toISOString());
    const id = await delivered(env, true);
    const r = await row(env, id);
    expect(r?.status).toBe('delivered');
    const event = await env.DB.prepare('SELECT detail, created_at FROM events WHERE request_id = ? AND kind = ?').bind(id, SOAK_STARTED_EVENT)
      .first<{ detail: string; created_at: string }>();
    expect(event?.created_at).toBe(r?.delivered_at);
    expect(event?.detail).toContain(CHECK);
  });
});

describe('report_soak', () => {
  it('settles a passed soak without reopening, then has no open soak left', async () => {
    const env = testEnv();
    await setSetting(env, SOAK_SETTING, on(), new Date().toISOString());
    const id = await delivered(env, true);
    const agent = ctxOf(env, AGENT);
    expect(await reportSoak(agent, id, true, 'Gate promote 1.3.74, stable 1.3.74.')).toEqual({ request_id: id, result: 'passed', reopened: false });
    expect((await row(env, id))?.status).toBe('delivered');
    expect(await kinds(env, id)).toContain(SOAK_PASSED_EVENT);
    await expect(reportSoak(agent, id, false, 'Gate rollback 1.3.74.')).rejects.toThrow(/không có soak/);
    expect(await runSoakSweep(env, Date.now() + 5 * HOUR)).toEqual([]);
  });

  it('reopens an accepted request on a failed soak, with the reason for the requester', async () => {
    const env = testEnv();
    await setSetting(env, SOAK_SETTING, on(), new Date().toISOString());
    const id = await delivered(env, true);
    await env.DB.prepare("UPDATE requests SET status = 'accepted', closed_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
    const outcome = await reportSoak(ctxOf(env, AGENT), id, false, 'Gate soak thấy crash trên V-Hotel, rollback 1.3.73.');
    expect(outcome).toEqual({ request_id: id, result: 'failed', reopened: true });
    const r = await row(env, id);
    expect([r?.status, r?.closed_at]).toEqual(['in_progress', null]);
    expect(await kinds(env, id)).toEqual(expect.arrayContaining([SOAK_FAILED_EVENT, 'action:reopen']));
    const comment = await env.DB.prepare('SELECT body, internal FROM comments WHERE request_id = ? ORDER BY id DESC').bind(id)
      .first<{ body: string; internal: number }>();
    expect(comment?.internal).toBe(0);
    expect(comment?.body).toContain('crash trên V-Hotel');
  });

  it('is staff only and needs a detail', async () => {
    const env = testEnv();
    await setSetting(env, SOAK_SETTING, on(), new Date().toISOString());
    const id = await delivered(env, true);
    await expect(reportSoak(ctxOf(env, PARTNER), id, true, 'Gate promote 1.3.74.')).rejects.toThrow(/quyền/);
    await expect(reportSoak(ctxOf(env, AGENT), id, true, 'ok')).rejects.toThrow(/detail/);
  });
});

describe('soak sweep', () => {
  it('reopens a soak with no result only after its end plus grace, once', async () => {
    const env = testEnv();
    await setSetting(env, SOAK_SETTING, on({ grace_minutes: 30 }), new Date().toISOString());
    const id = await delivered(env, true);
    const plain = await delivered(env, false);
    expect(await runSoakSweep(env, Date.now() + 2 * HOUR + 20 * 60_000)).toEqual([]);
    expect(await runSoakSweep(env, Date.now() + 2 * HOUR + 31 * 60_000)).toEqual([id]);
    expect((await row(env, id))?.status).toBe('in_progress');
    expect((await row(env, plain))?.status).toBe('delivered');
    expect(await runSoakSweep(env, Date.now() + 3 * HOUR)).toEqual([]);
  });

  it('settles pending soaks after the setting is switched off, and a redelivery without a soak replaces the old one', async () => {
    const env = testEnv();
    await setSetting(env, SOAK_SETTING, on(), new Date().toISOString());
    const pending = await delivered(env, true);
    const redone = await delivered(env, true);
    const agent = ctxOf(env, AGENT);
    await reportSoak(agent, redone, false, 'Gate soak thất bại lần đầu.');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await act(agent, redone, 'deliver', { solution: 'Sửa lỗi crash, phát hành 1.3.75.', result: 'Code đã live, đã soak xong.' });
    await setSetting(env, SOAK_SETTING, '', new Date().toISOString());
    expect(await runSoakSweep(env, Date.now() + 4 * HOUR)).toEqual([pending]);
    expect((await row(env, redone))?.status).toBe('delivered');
  });
});
