import { describe, expect, it } from 'vitest';
import { handleCloudMcp } from '../src/mcp/cloud';
import { dispatchBatch, type BatchResult } from '../src/services/batches';
import { cloudDeliverGap, effortStats, projectSignals, reviewPolicy } from '../src/services/cloudQuality';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv, COVERS } from './d1';

/** RT-0476: cloud sessions are held to real evidence, measured, and briefed from the project's own numbers. */

const none = () => undefined;
const TESTS = { command: 'pnpm vitest run test/a.test.ts', passed: 3, failed: 0 };
const GOOD = { solution: 'Sửa bộ lọc, PR https://github.com/o/r/pull/12', result: 'Đã chạy đúng trên console', verification: 'Nơi kiểm tra: https://x.test thấy đúng' + COVERS, tests: TESTS };

async function setup(count = 1) {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  for (let i = 0; i < count; i += 1) {
    const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `Yêu cầu số ${i + 1} của đối tác` });
    await act(ctxOf(env, OWNER), made.id, 'approve');
  }
  return env;
}

const batchOf = (result: BatchResult) => {
  if (result.state !== 'batch') throw new Error(`expected a batch, got ${result.state}`);
  return result;
};

const call = async (env: ReturnType<typeof testEnv>, token: string, name: string, args: Record<string, unknown>) =>
  ((await (await handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), none)).json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;

describe('cloud delivery evidence', () => {
  it('accepts a complete delivery', () => {
    expect(cloudDeliverGap(GOOD)).toBe('');
    expect(cloudDeliverGap({ ...GOOD, solution: 'Sửa xong (a1b2c3d)', result: '' })).toBe('');
  });

  it('refuses a delivery without verification, tests, a green run or a shipped commit', () => {
    expect(cloudDeliverGap({ ...GOOD, verification: '' })).toContain('verification');
    expect(cloudDeliverGap({ ...GOOD, tests: undefined })).toContain('kết quả kiểm thử');
    expect(cloudDeliverGap({ ...GOOD, tests: { ...TESTS, failed: 1 } })).toContain('1 lỗi');
    expect(cloudDeliverGap({ ...GOOD, tests: { ...TESTS, passed: 0 } })).toContain('passed = 0');
    expect(cloudDeliverGap({ ...GOOD, solution: 'Đã sửa', result: 'Chạy đúng' })).toContain('commit');
    expect(cloudDeliverGap({ ...GOOD, tests: { command: 'x' } })).toContain('tests.passed');
  });

  it('lets work without code through with a stated reason only', () => {
    const noCode = { ...GOOD, solution: 'Đổi cấu hình tenant', result: 'Đã áp dụng' };
    expect(cloudDeliverGap({ ...noCode, tests: { command: 'n/a: chỉ đổi cấu hình qua kênh vận hành', passed: 0, failed: 0 } })).toBe('');
    expect(cloudDeliverGap({ ...noCode, tests: { command: 'n/a', passed: 0, failed: 0 } })).toContain('lý do');
  });
});

describe('cloud effort and signals', () => {
  it('records minutes and review rounds of a cloud delivery and briefs the next batch from them', async () => {
    const env = await setup(1);
    const item = batchOf(await dispatchBatch(env, none)).items[0]!;
    const refused = await call(env, item.pass.token, 'deliver', { id: item.code, ...GOOD, tests: undefined });
    expect(refused.isError).toBe(true);
    await call(env, item.pass.token, 'record_review', { verdict: 'fail', rounds: 1, reviewer: 'opus', findings: 'Quên kiểm quyền tenant ở API xuất file' });
    await call(env, item.pass.token, 'record_review', { verdict: 'pass', rounds: 2, reviewer: 'opus' });
    await env.DB.prepare('UPDATE cloud_passes SET created_at = ? WHERE request_id = ?')
      .bind(new Date(Date.now() - 42 * 60_000).toISOString(), Number(item.code.slice(3))).run();
    const delivered = await call(env, item.pass.token, 'deliver', { id: item.code, ...GOOD });
    if (delivered.isError) throw new Error(delivered.content[0]!.text);

    const effort = await effortStats(env, 30);
    expect(effort).toMatchObject({ delivered: 1, median_minutes: 42, avg_rounds: 2, by_project: [{ project_id: 'pad-order', delivered: 1 }] });
    const signals = await projectSignals(env, 'pad-order');
    expect(signals).toContain('median 42 min');
    expect(signals).toContain('Quên kiểm quyền tenant');
    expect(signals).toContain('Not enough data');
  });

  it('picks the review policy from the first-round pass rate', () => {
    expect(reviewPolicy(2, 0)).toContain('Not enough data');
    expect(reviewPolicy(5, 2)).toContain('opus');
    expect(reviewPolicy(10, 10)).toContain('sonnet');
    expect(reviewPolicy(4, 4)).toContain('Average (');
    expect(reviewPolicy(10, 7)).toContain('Average (');
  });
});
