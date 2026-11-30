import { describe, expect, it } from 'vitest';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import { dispatchNext } from '../src/services/cloudDispatch';
import { HEALTH_SLOT_MS, MAX_ESCALATIONS_PER_DAY, ms, probe, recordJobFailures, runHealthCheck, type HealthRow } from '../src/services/healthCheck';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0357: the hub checks itself every 30 minutes, fixes what is safe and escalates the rest. */

const MIN = 60_000;
const none = () => undefined;

/** A hand-written client: answers each call in turn with the next JSON value and records the models asked. */
function fakeClient(answers: unknown[]): OpsClient & { models: string[] } {
  const models: string[] = [];
  return {
    models,
    beta: { messages: { create: async (params) => {
      models.push(String(params.model));
      const next = answers.shift();
      return {
        stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 100 },
        content: [{ type: 'text', text: JSON.stringify(next) }],
      } as unknown as OpsResponse;
    } } },
  };
}

const OK = { verdict: 'ok', summary: 'Hệ thống ổn', escalate: false, reason: 'không có gì' };
const PROBLEM = { verdict: 'problem', summary: 'Có việc kẹt', escalate: true, reason: 'chưa rõ nguyên nhân' };
const DIAGNOSIS = {
  diagnosis: 'Dispatcher không nhận lại lịch đến hạn.', file_fix: true, project_id: 'request-tracking',
  title: 'Sửa dispatcher không nhận lại lịch đến hạn', description: 'Hiện tượng và hướng sửa.', acceptance_criteria: 'Lịch đến hạn được nhận',
};

const row = (over: Partial<HealthRow>): HealthRow => ({
  id: 1, project_id: 'pad-order', status: 'in_progress', title: 't', waiting_on: '', waiting_note: '', waiting_until: '',
  waiting_blocked_by: null, claimed_by: '', claim_until: '', updated_at: new Date().toISOString(), claimed_at: '', claim_renewed_at: '', holder_seen_at: null, blocker_status: null,
  blocker_claimed_by: null, blocker_claim_until: null, blocker_updated_at: null,
  pass_seen: null, open_needs: 0, batch_id: null, batch_seen: null, batch_at: null, ...over,
});

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  await env.DB.prepare(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/Projects/request-tracking', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`).run();
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), created.id, 'approve');
  const sent: { message: string; call: boolean }[] = [];
  const send = async (message: unknown, call: boolean) => { sent.push({ message: String(message), call }); };
  return { env, id: created.id, sent, send };
}

describe('health probes', () => {
  const now = Date.parse('2026-11-20T12:00:00Z');
  const iso = (offset: number) => new Date(now + offset).toISOString();

  it('reads both ISO and SQLite times', () => {
    expect(ms('2026-11-20 12:00:00')).toBe(now);
    expect(ms('2026-11-20T12:00:00.000Z')).toBe(now);
    expect(ms('')).toBe(0);
  });

  it('flags an answer nobody took, a hub wait with nothing to wait for, a done blocker and a silent cloud session', () => {
    const keys = probe([
      row({ id: 1, waiting_on: 'scheduled', waiting_until: iso(-20 * MIN), claimed_by: 'cloud', claim_until: iso(60 * MIN), pass_seen: iso(-40 * MIN) }),
      row({ id: 2, waiting_on: 'hub', waiting_blocked_by: 9, blocker_status: 'accepted' }),
      row({ id: 3, waiting_on: 'hub', updated_at: iso(-45 * MIN) }),
      row({ id: 4, waiting_on: 'scheduled', waiting_until: iso(60 * MIN), waiting_note: 'Phiên AI trên cloud đang làm.', claimed_by: 'cloud',
        claim_until: iso(60 * MIN), pass_seen: iso(-70 * MIN) }),
      row({ id: 5, updated_at: iso(-3 * 60 * MIN) }),
      row({ id: 6, status: 'approved', updated_at: iso(-4 * 60 * MIN) }),
    ], [{ job: 'triage', error: 'boom', at: iso(-5 * MIN) }, { job: 'triage', error: 'boom', at: iso(-10 * MIN) }], now).map((f) => `${f.key}/${f.severity}`);
    expect(keys).toEqual([
      'answer_not_taken:1/high', 'hub_blocker_done:2/high', 'hub_no_need:3/medium', 'cloud_session_dead:4/medium',
      'orphan:5/medium', 'approved_idle:6/low', 'job_failed:triage/high',
    ]);
  });

  it('a due answer or incident only the cloud_off flag holds back is advisory: the iMac takes it (RT-1448)', () => {
    const due = row({ id: 20, waiting_on: 'scheduled', waiting_until: iso(-20 * MIN), claimed_by: 'cloud', claim_until: iso(60 * MIN), pass_seen: iso(-40 * MIN) });
    const idle = row({ id: 21, status: 'approved', type: 'bug', priority: 'high', updated_at: iso(-50 * MIN) });
    const skips = new Map([[20, { reason: 'cloud_off', streak: 5, last_at: iso(0) }], [21, { reason: 'cloud_off', streak: 5, last_at: iso(0) }]]);
    expect(probe([due, idle], [], now, undefined, undefined, skips).map((f) => `${f.key}/${f.severity}`)).toEqual(['answer_not_taken:20/low', 'incident_idle:21/low']);
  });

  it('names the holder, when it set the hold, its renewal and its last activity on a held due answer', () => {
    const held = row({ id: 8, waiting_on: 'scheduled', waiting_until: iso(-20 * MIN), claimed_by: 'imac', claim_until: iso(60 * MIN), pass_seen: iso(-40 * MIN),
      claimed_at: iso(-300 * MIN), claim_renewed_at: iso(-30 * MIN), holder_seen_at: iso(-2 * MIN), updated_at: iso(-90 * MIN) });
    const [finding] = probe([held], [], now);
    for (const part of ['imac', iso(60 * MIN), iso(-300 * MIN), iso(-30 * MIN), iso(-2 * MIN), iso(-90 * MIN)]) expect(finding?.detail).toContain(part);
    expect(probe([row({ ...held, claimed_at: '', claim_renewed_at: '', holder_seen_at: null })], [], now)[0]?.detail).toContain('không rõ');
  });

  it('raises an approved high or urgent bug nobody started after 45 minutes (RT-0504)', () => {
    const keys = probe([
      row({ id: 10, status: 'approved', type: 'bug', priority: 'high', updated_at: iso(-50 * MIN) }),
      row({ id: 11, status: 'approved', type: 'bug', priority: 'urgent', updated_at: iso(-30 * MIN) }),
      row({ id: 12, status: 'approved', type: 'feature', priority: 'high', updated_at: iso(-50 * MIN) }),
      row({ id: 13, status: 'approved', type: 'bug', priority: 'high', updated_at: iso(-50 * MIN), claimed_by: 'cloud', claim_until: iso(60 * MIN) }),
    ], [], now).map((f) => `${f.key}/${f.severity}`);
    expect(keys).toEqual(['incident_idle:10/high']);
  });

  it('rates a due answer nobody holds lower than one a live claim blocks', () => {
    const free = row({ id: 7, waiting_on: 'scheduled', waiting_until: iso(-20 * MIN), claimed_by: 'cloud', claim_until: iso(-MIN), pass_seen: iso(-40 * MIN) });
    expect(probe([free], [], now).map((f) => `${f.key}/${f.severity}`)).toEqual(['answer_not_taken:7/medium']);
    // RT-0886: a due request resting by design (RT-0904 wake_backoff) is named as such, not raised as not taken.
    expect(probe([free], [], now, undefined, new Set([7])).map((f) => `${f.key}/${f.severity}`)).toEqual(['wake_backoff:7/low']);
  });

  it('flags a wait on a blocker that itself stopped moving (RT-0393)', () => {
    const stalled = row({
      id: 8, waiting_on: 'hub', waiting_note: '[chờ phiên song song] tests/StorePos.Tests', waiting_blocked_by: 9,
      blocker_status: 'in_progress', blocker_claimed_by: 'cloud', blocker_claim_until: iso(-30 * MIN), blocker_updated_at: iso(-3 * 60 * MIN),
    });
    expect(probe([stalled], [], now).map((f) => `${f.key}/${f.severity}`)).toEqual(['hub_blocker_stalled:8/high']);
  });

  it('RT-1206: a hub wait with an open need and no holder, quiet over 60 minutes, goes back to the queue', () => {
    const idle = (minutes: number, over: Partial<HealthRow> = {}) =>
      row({ id: 9, waiting_on: 'hub', open_needs: 1, updated_at: iso(-minutes * MIN), ...over });
    const keys = (r: HealthRow) => probe([r], [], now).map((f) => `${f.key}/${f.severity}`);
    expect(keys(idle(61))).toEqual(['hub_wait_stale:9/medium']);
    expect(keys(idle(59))).toEqual([]);
    expect(keys(idle(120, { claimed_by: 'cloud', claim_until: iso(10 * MIN) }))).toEqual([]);
  });

  it('frees a file-conflict wait on a blocker parked for long (RT-0503)', () => {
    const base = { waiting_on: 'hub', waiting_note: '[chờ phiên song song] src/x.ts', waiting_blocked_by: 9, blocker_status: 'in_progress',
      blocker_claimed_by: 'cloud', blocker_claim_until: iso(60 * MIN), blocker_updated_at: iso(-10 * MIN) };
    expect(probe([
      row({ ...base, id: 11, blocker_waiting_on: 'scheduled', blocker_waiting_until: iso(24 * 60 * MIN) }),
      row({ ...base, id: 12, blocker_waiting_on: 'owner', blocker_waiting_until: '' }),
      // The dispatcher's own marker resumes within two hours: the blocker is being worked, so the wait holds.
      row({ ...base, id: 13, blocker_waiting_on: 'scheduled', blocker_waiting_until: iso(110 * MIN) }),
      // A capability wait (no conflict prefix) waits for the hand-over even when the blocker is parked.
      row({ ...base, id: 14, waiting_note: 'cần năng lực mới', blocker_waiting_on: 'owner' }),
    ], [], now).map((f) => f.key)).toEqual(['hub_blocker_parked:11', 'hub_blocker_parked:12']);
  });

  it('leaves alone what is legitimately waiting', () => {
    expect(probe([
      row({ waiting_on: 'scheduled', waiting_until: iso(-20 * MIN), waiting_note: '[cần iMac] thiết bị', pass_seen: iso(-40 * MIN) }),
      row({ waiting_on: 'scheduled', waiting_until: iso(-20 * MIN), pass_seen: iso(-10 * MIN) }),
      // A blocker still being worked on (live lease) is a real wait; a fresh touch counts too.
      row({ waiting_on: 'hub', waiting_blocked_by: 9, blocker_status: 'in_progress', blocker_claimed_by: 'cloud',
        blocker_claim_until: iso(30 * MIN), blocker_updated_at: iso(-4 * 60 * MIN) }),
      row({ waiting_on: 'hub', waiting_blocked_by: 9, blocker_status: 'in_progress', blocker_updated_at: iso(-10 * MIN) }),
      row({ waiting_on: 'hub', open_needs: 1, updated_at: iso(-45 * MIN) }),
      row({ waiting_on: 'hub', waiting_note: '[chờ phiên song song] x', updated_at: iso(-45 * MIN) }),
      row({ waiting_on: 'owner', updated_at: iso(-5 * 60 * MIN) }),
      row({ claimed_by: 'imac', claim_until: iso(30 * MIN), updated_at: iso(-3 * 60 * MIN) }),
    ], [{ job: 'triage', error: 'old', at: iso(-2 * 60 * MIN) }], now)).toEqual([]);
  });
});

describe('runHealthCheck', () => {
  it('runs once per 30-minute slot, on Haiku, and stays quiet when all is well', async () => {
    const { env, sent, send } = await setup();
    const client = fakeClient([OK, OK]);
    const now = Math.floor(Date.now() / HEALTH_SLOT_MS) * HEALTH_SLOT_MS + MIN; // early in a slot, so +5 min stays inside it
    expect((await runHealthCheck(env, now, client, send)).ran).toBe(true);
    expect((await runHealthCheck(env, now + 5 * MIN, client, send)).ran).toBe(false);
    expect(client.models).toEqual(['claude-haiku-5-5']);
    expect(sent).toEqual([]);
    const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'health'").first<{ n: number }>();
    expect(usage?.n).toBe(1);
  });

  it('needs no self-check fix for a silent cloud session: its claim ran out and the dispatcher re-takes it (RT-0560)', async () => {
    const { env, id, sent, send } = await setup();
    const start = Date.now();
    expect(await dispatchNext(env, none, start)).toMatchObject({ state: 'work' });
    const later = start + 70 * MIN;
    const report = await runHealthCheck(env, later, fakeClient([OK]), send);
    expect(report.findings.filter((f) => f.key.endsWith(`:${id}`))).toEqual([]);
    expect(sent).toEqual([]);
    expect(await dispatchNext(env, none, later + 1000)).toMatchObject({ state: 'work' });
    const released = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'claim_released'").bind(id).first<{ n: number }>();
    expect(released?.n).toBe(1);
  });

  it('releases an expired lease on a request nobody holds and writes one event per fix (RT-0393)', async () => {
    const { env, id, send } = await setup();
    const now = Date.now();
    await env.DB.prepare(
      "UPDATE requests SET status = 'in_progress', waiting_on = '', claimed_by = 'cloud', claim_until = ?, updated_at = ? WHERE id = ?",
    ).bind(new Date(now - 30 * MIN).toISOString(), new Date(now - 3 * 60 * MIN).toISOString(), id).run();
    const report = await runHealthCheck(env, now, fakeClient([OK]), send);
    expect(report.findings).toMatchObject([{ key: `orphan:${id}`, fixed: false, fixing: true }]);
    const after = await env.DB.prepare('SELECT claimed_by, claim_until, waiting_on FROM requests WHERE id = ?').bind(id).first();
    expect(after).toMatchObject({ claimed_by: '', claim_until: '', waiting_on: 'scheduled' });
    // A second slot on the same data must not add a duplicate event.
    await runHealthCheck(env, now + HEALTH_SLOT_MS, fakeClient([OK]), send);
    const events = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'health_fix'").bind(id).first<{ n: number }>();
    expect(events?.n).toBe(1);
  });

  it('keeps a live lease even when the request looks idle', async () => {
    const { env, id, send } = await setup();
    const now = Date.now();
    await env.DB.prepare(
      "UPDATE requests SET status = 'in_progress', waiting_on = '', claimed_by = 'imac', claim_until = ?, updated_at = ? WHERE id = ?",
    ).bind(new Date(now + 30 * MIN).toISOString(), new Date(now - 3 * 60 * MIN).toISOString(), id).run();
    const report = await runHealthCheck(env, now, fakeClient([OK]), send);
    expect(report.findings).toEqual([]);
    expect(await env.DB.prepare('SELECT claimed_by FROM requests WHERE id = ?').bind(id).first('claimed_by')).toBe('imac');
  });

  it('frees a directory wait once the blocker itself stalled (RT-0393)', async () => {
    const { env, id, send } = await setup();
    const now = Date.now();
    const blocker = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), blocker.id, 'approve');
    await env.DB.prepare(
      "UPDATE requests SET status = 'in_progress', claimed_by = 'cloud', claim_until = ?, updated_at = ? WHERE id = ?",
    ).bind(new Date(now - 30 * MIN).toISOString(), new Date(now - 3 * 60 * MIN).toISOString(), blocker.id).run();
    await env.DB.prepare(
      `UPDATE requests SET status = 'in_progress', waiting_on = 'hub', waiting_blocked_by = ?, waiting_note = '[chờ phiên song song] tests',
        updated_at = ? WHERE id = ?`,
    ).bind(blocker.id, new Date(now - 60 * MIN).toISOString(), id).run();
    const report = await runHealthCheck(env, now, fakeClient([OK]), send);
    // The blocker's own dead lease is released in the same pass, so both are applied (RT-1154: confirmed only by a later round).
    expect(report.findings).toMatchObject([{ key: `hub_blocker_stalled:${id}`, fixed: false, fixing: true }, { key: `orphan:${blocker.id}`, fixed: false, fixing: true }]);
    const after = await env.DB.prepare('SELECT waiting_on, waiting_blocked_by FROM requests WHERE id = ?').bind(id).first();
    expect(after).toMatchObject({ waiting_on: 'scheduled', waiting_blocked_by: null });
  });

  it('marks a fix as "đã tự sửa" only after a later round sees the request taken again (RT-1154)', async () => {
    const { env, id, send } = await setup();
    const now = Date.now();
    await env.DB.prepare(
      "UPDATE requests SET status = 'in_progress', waiting_on = '', claimed_by = 'cloud', claim_until = ?, updated_at = ? WHERE id = ?",
    ).bind(new Date(now - 30 * MIN).toISOString(), new Date(now - 3 * 60 * MIN).toISOString(), id).run();
    const first = await runHealthCheck(env, now, fakeClient([OK]), send);
    expect(first.findings).toMatchObject([{ key: `orphan:${id}`, fixed: false, fixing: true }]);
    // Nobody took it: the next slot keeps it "đang xử lý" (no confirmation), and never claims a fix.
    const second = await runHealthCheck(env, now + 31 * MIN, fakeClient([OK]), send);
    expect(second.findings.some((f) => f.fixed)).toBe(false);
    // A session takes it (a write after the fix): the following slot confirms.
    await env.DB.prepare("UPDATE requests SET claimed_by = 'cloud', claim_until = ?, updated_at = ? WHERE id = ?")
      .bind(new Date(now + 90 * MIN).toISOString(), new Date(now + 40 * MIN).toISOString(), id).run();
    const third = await runHealthCheck(env, now + 62 * MIN, fakeClient([OK]), send);
    expect(third.findings).toContainEqual(expect.objectContaining({ key: `fix_confirmed:orphan:${id}`, fixed: true }));
  });

  it('reports a fix nobody confirmed after the window as open, not fixed (RT-1154)', async () => {
    const { env, id, send } = await setup();
    const now = Date.now();
    await env.DB.prepare(
      "UPDATE requests SET status = 'in_progress', waiting_on = '', claimed_by = 'cloud', claim_until = ?, updated_at = ? WHERE id = ?",
    ).bind(new Date(now - 30 * MIN).toISOString(), new Date(now - 3 * 60 * MIN).toISOString(), id).run();
    await runHealthCheck(env, now, fakeClient([OK]), send);
    const late = await runHealthCheck(env, now + 100 * MIN, fakeClient([OK]), send);
    expect(late.findings).toContainEqual(expect.objectContaining({ key: `fix_unconfirmed:orphan:${id}`, fixed: false }));
  });

  it('escalates a serious finding it cannot fix to Sonnet, which files an approved fix request, at most a few a day', async () => {
    const { env, id, sent, send } = await setup();
    const now = Date.now();
    // Due an hour ago, held by a machine whose claim lives on: not the hub's to release.
    await env.DB.prepare(
      "UPDATE requests SET status = 'in_progress', waiting_on = 'scheduled', waiting_until = ?, claimed_by = 'imac', claim_until = ? WHERE id = ?",
    ).bind(new Date(now - 60 * MIN).toISOString(), new Date(now + 60 * MIN).toISOString(), id).run();
    const client = fakeClient([PROBLEM, DIAGNOSIS]);
    const report = await runHealthCheck(env, now, client, send);
    expect(client.models).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5']);
    expect(report).toMatchObject({ escalated: true, findings: [{ key: `answer_not_taken:${id}`, fixed: false }] });
    const filed = await env.DB.prepare('SELECT project_id, origin, priority, status FROM requests WHERE id = ?').bind(report.filed).first();
    expect(filed).toMatchObject({ project_id: 'request-tracking', origin: 'ai_grant', priority: 'high' });
    expect(sent.at(-1)).toMatchObject({ call: false, message: expect.stringContaining('Đã mở yêu cầu sửa') });

    let at = now;
    for (let i = 1; i < MAX_ESCALATIONS_PER_DAY + 2; i += 1) {
      at += HEALTH_SLOT_MS;
      await runHealthCheck(env, at, fakeClient([PROBLEM, DIAGNOSIS]), send);
    }
    const state = JSON.parse(String(await env.DB.prepare("SELECT value FROM settings WHERE key = 'health_state'").first('value')));
    expect(state.escalations).toBeLessThanOrEqual(MAX_ESCALATIONS_PER_DAY);
  });

  it('a call text carries only the serious findings, never the cost-cap percentages (RT-1448)', async () => {
    const { env, sent, send } = await setup();
    const now = Date.now();
    await recordJobFailures(env, [{ job: 'triage', error: 'D1 timeout', at: new Date(now - MIN).toISOString() }], now);
    await recordJobFailures(env, [{ job: 'triage', error: 'D1 timeout', at: new Date(now).toISOString() }], now);
    await runHealthCheck(env, now, null, send);
    const call = sent.find((s) => s.call);
    expect(call?.message).toContain('triage');
    expect(call?.message).not.toMatch(/trần|chi phí mềm/);
  });

  it('cost caps far over (826%) alone raise no call, file no request and ask nobody (RT-1448)', async () => {
    const { env, sent, send } = await setup();
    const now = Date.now();
    const at = new Date(now - MIN).toISOString();
    await env.DB.prepare(`INSERT INTO ai_session_usage (session_id, day, slot, model, machine, input_tokens, cache_read, cache_write_5m, cache_write_1h, output_tokens, list_cost_usd, received_at)
      VALUES ('s-heavy-0001', ?, 0, 'claude-opus-5-5', 'cloud-a3', 0, 0, 0, 0, 0, 5000, ?)`).bind(at.slice(0, 10), at).run();
    const before = Number(await env.DB.prepare('SELECT COUNT(*) AS n FROM requests').first('n'));
    const report = await runHealthCheck(env, now, null, send);
    expect(report.findings.some((f) => f.key === 'cloud_cost_day')).toBe(true);
    expect(report.findings.every((f) => f.severity !== 'high')).toBe(true);
    expect(sent.some((s) => s.call)).toBe(false);
    expect(Number(await env.DB.prepare('SELECT COUNT(*) AS n FROM requests').first('n'))).toBe(before);
    expect(Number(await env.DB.prepare('SELECT COUNT(*) AS n FROM decision_asks').first('n'))).toBe(0);
  });

  it('sees cron jobs that failed since the last check', async () => {
    const { env, sent, send } = await setup();
    const now = Date.now();
    await recordJobFailures(env, [{ job: 'triage', error: 'D1 timeout', at: new Date(now - MIN).toISOString() }], now);
    await recordJobFailures(env, [{ job: 'triage', error: 'D1 timeout', at: new Date(now).toISOString() }], now);
    const report = await runHealthCheck(env, now, null, send);
    expect(report.findings).toMatchObject([{ key: 'job_failed:triage', severity: 'high' }]);
    // No key: no model, so the owner is called for the serious problem nobody could take.
    expect(sent.at(-1)).toMatchObject({ call: true });
  });
});
