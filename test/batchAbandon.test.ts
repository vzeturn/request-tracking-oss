import { describe, expect, it } from 'vitest';
import { handleDispatch } from '../src/mcp/dispatch';
import { accountName } from '../src/services/accountLanes';
import { recordBatchStop } from '../src/services/batchAbandon';
import { dispatchBatch, type BatchResult } from '../src/services/batches';
import { runHealthCheck } from '../src/services/healthCheck';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { topSpend } from '../src/services/cloudCostGuard';
import { anomalyFindings } from '../src/services/aiAnomaly';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0882: a batch whose lead session went quiet is abandoned by the 5-minute job; the stop reason is kept. */

const MIN = 60_000;
const none = () => undefined;
const ACCOUNT = accountName('1'); // the account CLOUD_DISPATCH_TOKEN belongs to

async function start() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu của lô bị bỏ rơi' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  const t0 = Date.now();
  const result: BatchResult = await dispatchBatch(env, none, t0, undefined, 1, null, ACCOUNT);
  if (result.state !== 'batch') throw new Error('expected a batch');
  return { env, t0, batchId: result.batch_id, id: made.id };
}

const batchRow = (env: ReturnType<typeof testEnv>, id: number) =>
  env.DB.prepare('SELECT stop_reason, dirty, dirty_note, abandoned_at FROM dispatch_batches WHERE id = ?').bind(id)
    .first<{ stop_reason: string; dirty: number; dirty_note: string; abandoned_at: string }>();
const activeItems = async (env: ReturnType<typeof testEnv>) =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM batch_items WHERE active = 1').first<{ n: number }>())?.n;

describe('abandoning a silent batch', () => {
  it('keeps a batch silent for less than the threshold', async () => {
    const { env, t0, batchId } = await start();
    const report = await runHealthCheck(env, t0 + 50 * MIN, null, async () => undefined);
    expect(report.findings.filter((f) => f.key.startsWith('batch_'))).toEqual([]);
    expect(await activeItems(env)).toBe(1);
    expect((await batchRow(env, batchId))?.abandoned_at).toBe('');
  });

  it('releases a clean batch past the threshold in one go, logs batch + request + minutes, and records why', async () => {
    const { env, t0, batchId, id } = await start();
    const report = await runHealthCheck(env, t0 + 70 * MIN, null, async () => undefined);
    expect(report.findings).toMatchObject([{ key: `batch_stuck:${batchId}`, fixed: false, fixing: true }]);
    expect(await activeItems(env)).toBe(0);
    const row = await batchRow(env, batchId);
    expect(row?.abandoned_at).not.toBe('');
    expect(row?.stop_reason).toMatch(/^abandoned: lead session silent [67]\d min$/);
    const event = await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'health_fix'").bind(id).first<{ detail: string }>();
    expect(event?.detail).toMatch(new RegExp(`lô ${batchId}, phiên trưởng nhóm im [67]\\d phút, trả RT-0*${id} `));
    const req = await env.DB.prepare('SELECT claim_until FROM requests WHERE id = ?').bind(id).first<{ claim_until: string }>();
    expect(Date.parse(req!.claim_until)).toBeLessThanOrEqual(t0 + 70 * MIN);
  });

  it('honours dispatch_tuning.batch_silent_minutes', async () => {
    const { env, t0, batchId } = await start();
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"batch_silent_minutes\":30}', ?)").bind(new Date(t0).toISOString()).run();
    const report = await runHealthCheck(env, t0 + 40 * MIN, null, async () => undefined);
    expect(report.findings).toMatchObject([{ key: `batch_stuck:${batchId}`, fixed: false, fixing: true }]);
  });

  it('keeps a batch with unsaved changes and reports it separately, then releases after the bounded hold', async () => {
    const { env, t0, batchId } = await start();
    await recordBatchStop(env, ACCOUNT, batchId, 'script error (exit 1)', true, 'unsaved changes in: RequestTracking', t0 + MIN);
    const held = await runHealthCheck(env, t0 + 70 * MIN, null, async () => undefined);
    expect(held.findings).toMatchObject([{ key: `batch_dirty:${batchId}`, fixed: false }]);
    expect(held.findings[0]!.detail).toContain('RequestTracking');
    expect(await activeItems(env)).toBe(1);
    // Past batch_dirty_hold_minutes (default 360) the flag no longer pins the request.
    const later = await runHealthCheck(env, t0 + 370 * MIN + 30 * MIN, null, async () => undefined);
    expect(later.findings).toMatchObject([{ key: `batch_stuck:${batchId}`, fixed: false, fixing: true }]);
    expect(await activeItems(env)).toBe(0);
    expect((await batchRow(env, batchId))?.stop_reason).toBe('script error (exit 1)'); // first reason stays
  });
});

describe('dispatch while a batch is silent but not yet abandoned (review C1)', () => {
  const again = (env: ReturnType<typeof testEnv>, at: number) => dispatchBatch(env, none, at, undefined, 1, null, ACCOUNT);

  it('does not hand a clean silent batch\'s request to another session before the threshold', async () => {
    const { env, t0, id } = await start();
    const second = await again(env, t0 + 45 * MIN);
    expect(second.state === 'batch' ? second.items.map((i) => i.id) : []).not.toContain(id);
    expect(await activeItems(env)).toBe(1);
  });

  it('keeps a dirty batch\'s request away from other sessions until the dirty hold ends', async () => {
    const { env, t0, batchId, id } = await start();
    await recordBatchStop(env, ACCOUNT, batchId, 'interrupted by signal', true, 'unsaved changes in: repo', t0 + MIN);
    const during = await again(env, t0 + 90 * MIN);
    expect(during.state === 'batch' ? during.items.map((i) => i.id) : []).not.toContain(id);
  });
});

describe('stop reason of a batch', () => {
  it('keeps the first reason, takes the last dirty report, and refuses another account', async () => {
    const { env, t0, batchId } = await start();
    await recordBatchStop(env, ACCOUNT, batchId, 'finished: end the session', true, 'unsaved changes in: a', t0);
    await recordBatchStop(env, ACCOUNT, batchId, 'interrupted by signal', false, '', t0 + 1);
    expect(await batchRow(env, batchId)).toMatchObject({ stop_reason: 'finished: end the session', dirty: 0, dirty_note: '' });
    await expect(recordBatchStop(env, 'other', batchId, 'x', false, '', t0)).rejects.toMatchObject({ status: 403 });
  });

  it('is recorded through the dispatch endpoint (mode batch_stop)', async () => {
    const { env, batchId } = await start();
    const asked = await handleDispatch({ ...env, CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer dispatch-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'batch_stop', batch_id: batchId, stop_reason: 'finished: ok' }),
    }), none);
    expect(asked.status).toBe(200);
    expect((await batchRow(env, batchId))?.stop_reason).toBe('finished: ok');
  });
});

describe('alert detail', () => {
  it('lists every cross-project key ask with request, session and target kit', () => {
    const at = new Date().toISOString();
    const asks = [761, 763, 776, 790].map((n) => ({ kind: 'kit_cross_project' as const, at, detail: `RT-0${n} (x, phiên lô ${n}) đòi kit của sea-pms` }));
    const found = anomalyFindings(asks, null, Date.now());
    expect(found[0]!.title).toContain('4 lần');
    for (const n of [761, 763, 776, 790]) expect(found[0]!.detail).toContain(`RT-0${n}`);
  });

  it('names the top account/model of the spend', () => {
    const text = topSpend([
      { session_id: 'a', machine: 'cloud-a1', model: 'claude-sonnet-5-5', usd: 30 },
      { session_id: 'b', machine: 'cloud-a3', model: 'claude-opus-5-5', usd: 90 },
    ]);
    expect(text).toBe('Top account/model: cloud-a3:opus $90 (1 phiên); cloud-a1:sonnet $30 (1 phiên).');
  });
});
