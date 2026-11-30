import { describe, expect, it } from 'vitest';
import { handleCloudMcp } from '../src/mcp/cloud';
import { handleDispatch } from '../src/mcp/dispatch';
import { setAutonomyPause } from '../src/services/autonomyPause';
import { setDispatchTuning } from '../src/services/dispatchTuning';
import { BATCH_SIZE, dispatchBatch, reviewStats, type BatchResult } from '../src/services/batches';
import { dispatchNext } from '../src/services/cloudDispatch';
import { runHealthCheck } from '../src/services/healthCheck';
import { createRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import { declareScope } from '../src/services/workScopes';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0362 (ADR 0061): a lead session takes a batch of non-conflicting requests of one project and reviews each. */

const MIN = 60_000;
const none = () => undefined;

async function setup(count = 4) {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const ids: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `Yêu cầu số ${i + 1} của đối tác` });
    await act(ctxOf(env, OWNER), made.id, 'approve');
    ids.push(made.id);
  }
  return { env, ids };
}

const batchOf = (result: BatchResult) => {
  if (result.state !== 'batch') throw new Error(`expected a batch, got ${result.state}`);
  return result;
};

const call = (env: ReturnType<typeof testEnv>, token: string, name: string, args: Record<string, unknown> = {}) =>
  handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), none);

const resultOf = async (response: Response) =>
  ((await response.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;

describe('batch grant', () => {
  it('grants one request per session (BATCH_SIZE), with its own claim and pass', async () => {
    const { env, ids } = await setup(4);
    const batch = batchOf(await dispatchBatch(env, none));
    expect(batch.items).toHaveLength(BATCH_SIZE);
    expect(new Set(batch.items.map((i) => i.pass.token)).size).toBe(BATCH_SIZE);
    expect(batch.lead_brief).toContain('record_review');
    expect(batch.lead_brief).toContain('no evidence for a criterion means do not deliver yet (RT-0557)');
    expect(batch.lead_brief).toContain('criterion -> proof');
    expect(batch.lead_brief).toContain('Gate none: the proof lines go in verification');
    const rows = (await env.DB.prepare('SELECT request_id FROM batch_items WHERE batch_id = ? AND active = 1').bind(batch.batch_id)
      .all<{ request_id: number }>()).results.map((r) => r.request_id).sort();
    expect(rows).toHaveLength(BATCH_SIZE);
    const claimed = await env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE claimed_by = 'cloud' AND status = 'in_progress'").first<{ n: number }>();
    expect(claimed?.n).toBe(BATCH_SIZE);
    expect(BATCH_SIZE).toBe(1);
    expect(ids).toHaveLength(4); // the other three are left for their own sessions
  });

  it('skips a request that waits on one picked or whose declared files overlap', async () => {
    const { env, ids } = await setup(3);
    const [a, b, c] = ids as [number, number, number];
    await declareScope(ctxOf(env, AGENT), a, ['src/app.ts']);
    await declareScope(ctxOf(env, AGENT), b, ['src/app.ts']);
    await env.DB.prepare('UPDATE requests SET waiting_blocked_by = ? WHERE id = ?').bind(a, c).run();
    const batch = batchOf(await dispatchBatch(env, none));
    expect(batch.items).toHaveLength(1);
  });

  it('answers the dispatch endpoint in batch mode', async () => {
    const { env } = await setup(2);
    const response = await handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer dispatch-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'batch', project_id: 'pad-order' }),
    }), none);
    expect(await response.json()).toMatchObject({ state: 'batch', project_id: 'pad-order' });
  });

  it('sends the session budget from dispatch_tuning with every answer; a gated idle gets no idle wait (RT-0938)', async () => {
    const { env } = await setup(1);
    const ask = async () => (await handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer dispatch-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'batch' }),
    }), none)).json();
    expect(await ask()).toMatchObject({ state: 'batch', session_budget: { batches: 4, minutes: 120, idle_minutes: 15 } });
    await setDispatchTuning(ctxOf(env, OWNER), { session_max_batches: 6, session_max_minutes: 90, session_idle_minutes: 5 });
    expect(await ask()).toMatchObject({ state: 'idle', session_budget: { batches: 6, minutes: 90, idle_minutes: 5 } });
    await setAutonomyPause(ctxOf(env, OWNER), { paused: true, reason: 'owner test pause' });
    expect(await ask()).toMatchObject({ state: 'idle', session_budget: { idle_minutes: 0 } });
  });
});

describe('batch heartbeat and release', () => {
  it('keeps every sibling claim alive on a call through any one pass', async () => {
    const { env } = await setup(2);
    const batch = batchOf(await dispatchBatch(env, none));
    await env.DB.prepare("UPDATE requests SET claim_until = '2000-01-01T00:00:00.000Z', waiting_until = '2000-01-01T00:00:00.000Z' WHERE claimed_by = 'cloud'").run();
    await call(env, batch.items[0]!.pass.token, 'get_request', { id: batch.items[0]!.code });
    const stale = await env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE claimed_by = 'cloud' AND claim_until < ?")
      .bind(new Date().toISOString()).first<{ n: number }>();
    expect(stale?.n).toBe(0);
    // The dispatch's "working" schedule of every sibling moves with the claim too (RT-0560).
    const due = await env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE claimed_by = 'cloud' AND waiting_until < ?")
      .bind(new Date().toISOString()).first<{ n: number }>();
    expect(due?.n).toBe(0);
  });

  it('releases the whole batch when the lead session goes silent', async () => {
    const { env } = await setup(2);
    const start = Date.now();
    const batch = batchOf(await dispatchBatch(env, none, start));
    const later = start + 70 * MIN;
    const report = await runHealthCheck(env, later, null, async () => undefined);
    expect(report.findings).toMatchObject([{ key: `batch_stuck:${batch.batch_id}`, fixed: false, fixing: true }]);
    const active = await env.DB.prepare('SELECT COUNT(*) AS n FROM batch_items WHERE active = 1').first<{ n: number }>();
    expect(active?.n).toBe(0);
    expect(await dispatchNext(env, none, later + 1000)).toMatchObject({ state: 'work' });
  });

  it('frees the batch slot and hold of a silent lead\'s request parked on a partner, keeping its wait (RT-0894)', async () => {
    const { env } = await setup(2);
    const start = Date.now();
    const batch = batchOf(await dispatchBatch(env, none, start));
    const id = Number(batch.items[0]!.code.slice(3));
    await env.DB.prepare("UPDATE requests SET waiting_on = 'partner', waiting_note = 'Chờ bên yêu cầu', waiting_until = '' WHERE id = ?").bind(id).run();
    const later = start + 70 * MIN;
    const report = await runHealthCheck(env, later, null, async () => undefined);
    expect(report.findings).toMatchObject([{ key: `batch_stuck:${batch.batch_id}`, fixed: false, fixing: true }]);
    const row = await env.DB.prepare('SELECT claimed_by, waiting_on, waiting_note FROM requests WHERE id = ?').bind(id)
      .first<{ claimed_by: string; waiting_on: string; waiting_note: string }>();
    expect(row).toEqual({ claimed_by: '', waiting_on: 'partner', waiting_note: 'Chờ bên yêu cầu' });
    const active = await env.DB.prepare('SELECT COUNT(*) AS n FROM batch_items WHERE request_id = ? AND active = 1').bind(id).first<{ n: number }>();
    expect(active?.n).toBe(0);
    const logged = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'health_fix'").bind(id).first<{ n: number }>();
    expect(logged?.n).toBe(1);
    // A second check finds nothing left to release.
    expect((await runHealthCheck(env, later + 5 * MIN, null, async () => undefined)).findings).toEqual([]);
  });

  it('uses the configured silence threshold for a lead session (RT-0894)', async () => {
    const { env } = await setup(2);
    await setSetting(env, 'dispatch_tuning', JSON.stringify({ batch_silent_minutes: 20 }), new Date().toISOString());
    const start = Date.now();
    const batch = batchOf(await dispatchBatch(env, none, start));
    const report = await runHealthCheck(env, start + 25 * MIN, null, async () => undefined);
    expect(report.findings).toMatchObject([{ key: `batch_stuck:${batch.batch_id}`, fixed: false, fixing: true }]);
  });

  it('keeps a live batch\'s request from other sessions after its claim lapsed, until the silence threshold passes (RT-0894)', async () => {
    const { env } = await setup(1);
    await setSetting(env, 'dispatch_tuning', JSON.stringify({ batch_silent_minutes: 240 }), new Date().toISOString());
    const start = Date.now();
    batchOf(await dispatchBatch(env, none, start));
    // Minute 35: the 30-minute claim lapsed, but the lead has been silent for less than the 240-minute threshold.
    expect(await dispatchNext(env, none, start + 35 * MIN)).toMatchObject({ state: 'idle' });
    expect(await dispatchBatch(env, none, start + 35 * MIN)).toMatchObject({ state: 'idle' });
    expect(await dispatchNext(env, none, start + 200 * MIN)).toMatchObject({ state: 'idle' });
    // Past the threshold the hold is gone: the request is claimable again (and the health job releases the batch slot).
    expect(await dispatchNext(env, none, start + 245 * MIN)).toMatchObject({ state: 'work' });
  });

  it('releases the claim of a silent lead whose request was resumed with no schedule (RT-0886)', async () => {
    const { env } = await setup(2);
    const start = Date.now();
    const batch = batchOf(await dispatchBatch(env, none, start));
    const id = Number(batch.items[0]!.code.slice(3));
    // The session resumed its request (no wait) and then went silent: the claim is still the cloud's, nothing is scheduled.
    await env.DB.prepare("UPDATE requests SET waiting_on = '', waiting_note = '', waiting_until = '' WHERE id = ?").bind(id).run();
    const later = start + 70 * MIN;
    await env.DB.prepare('UPDATE requests SET claim_until = ? WHERE id = ?').bind(new Date(later + 50 * MIN).toISOString(), id).run();
    const report = await runHealthCheck(env, later, null, async () => undefined);
    expect(report.findings).toMatchObject([{ key: `batch_stuck:${batch.batch_id}`, fixed: false, fixing: true }]);
    const row = await env.DB.prepare('SELECT claimed_by, waiting_on, claim_until FROM requests WHERE id = ?').bind(id)
      .first<{ claimed_by: string; waiting_on: string; claim_until: string }>();
    expect(row?.waiting_on).toBe('scheduled');
    expect(row!.claim_until <= new Date(later).toISOString()).toBe(true);
    expect(await dispatchNext(env, none, later + 1000)).toMatchObject({ state: 'work', code: batch.items[0]!.code });
  });

  it('returns a request the live lead session never touched to the queue', async () => {
    const { env } = await setup(2);
    // Batches hold one request now; a batch left over from before that rule is rebuilt by moving the second item in.
    const batch = batchOf(await dispatchBatch(env, none));
    const second = batchOf(await dispatchBatch(env, none));
    await env.DB.prepare('UPDATE batch_items SET batch_id = ? WHERE batch_id = ?').bind(batch.batch_id, second.batch_id).run();
    const worked = batch.items[0]!;
    const idle = second.items[0]!;
    // Granted three hours ago; the session has worked one request since, never the other.
    const granted = new Date(Date.now() - 3 * 60 * MIN).toISOString();
    await env.DB.prepare('UPDATE dispatch_batches SET created_at = ?').bind(granted).run();
    await env.DB.prepare('UPDATE cloud_passes SET created_at = ?').bind(granted).run();
    const now = Date.now();
    await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?')
      .bind(new Date(now - 5 * MIN).toISOString(), Number(worked.code.slice(3))).run();
    const report = await runHealthCheck(env, now, null, async () => undefined);
    const idleId = Number(idle.code.slice(3));
    expect(report.findings).toMatchObject([{ key: `batch_item_idle:${idleId}`, fixed: false, fixing: true }]);
    const left = await env.DB.prepare('SELECT request_id FROM batch_items WHERE active = 1').all<{ request_id: number }>();
    expect(left.results.map((r) => r.request_id)).toEqual([Number(worked.code.slice(3))]);
  });
});

describe('independent review', () => {
  it('refuses deliver of a batch item until a passing review, and counts the rounds', async () => {
    const { env } = await setup(1);
    const batch = batchOf(await dispatchBatch(env, none));
    const item = batch.items[0]!;
    const deliver = {
      id: item.code, solution: 'Đã sửa, commit 3f9c2ab', result: 'Chạy đúng', verification: 'Nơi kiểm tra: https://rt.test — thấy đúng',
      tests: { command: 'pnpm vitest run test/x.test.ts', passed: 4, failed: 0 },
    };
    const refused = await resultOf(await call(env, item.pass.token, 'deliver', deliver));
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('record_review');

    const noFindings = await resultOf(await call(env, item.pass.token, 'record_review', { verdict: 'fail', rounds: 1 }));
    expect(noFindings.isError).toBe(true);
    await call(env, item.pass.token, 'record_review', { verdict: 'fail', rounds: 1, reviewer: 'task-reviewer', findings: 'Thiếu test' });
    expect((await resultOf(await call(env, item.pass.token, 'deliver', deliver))).isError).toBe(true);
    const passed = await resultOf(await call(env, item.pass.token, 'record_review', { verdict: 'pass', rounds: 2, reviewer: 'task-reviewer' }));
    expect(passed.isError).toBeUndefined();
    const delivered = await resultOf(await call(env, item.pass.token, 'deliver', deliver));
    expect(delivered.content[0]!.text).not.toContain('record_review');

    const stats = await reviewStats(env, 30);
    expect(stats).toMatchObject({ reviewed: 1, passed: 1, first_round: 0, avg_rounds: 2, by_project: [{ project_id: 'pad-order', reviewed: 1 }] });
  });
});
