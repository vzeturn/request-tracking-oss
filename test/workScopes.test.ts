import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act, setWaiting } from '../src/services/workflow';
import { dispatchNext } from '../src/services/cloudDispatch';
import { normalizePaths, overlapOf } from '../src/services/workScopes';
import { handleCloudMcp } from '../src/mcp/cloud';
import { AGENT, COVERS, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const none = () => undefined;

async function twoSessions() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  for (const title of ['Việc thứ nhất của đối tác', 'Việc thứ hai của đối tác']) {
    const r = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title });
    await act(ctxOf(env, OWNER), r.id, 'approve');
  }
  const a = await dispatchNext(env, none);
  const b = await dispatchNext(env, none);
  if (a.state !== 'work' || b.state !== 'work') throw new Error('expected two sessions');
  return { env, a, b };
}

const declare = async (env: ReturnType<typeof testEnv>, token: string, paths: string[]) => {
  const reply = await handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'declare_scope', arguments: { paths } } }),
  }), none);
  if (!reply.ok) return { error: `HTTP ${reply.status}` };
  const body = (await reply.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  return body.result.isError ? { error: body.result.content[0].text } : JSON.parse(body.result.content[0].text);
};

describe('parallel sessions keep off each other\'s files (RT-0354)', () => {
  it('normalizes paths and finds overlaps by containment, never on the changelog', () => {
    expect(normalizePaths(['./web/src/console/', 'src/a.ts', 'web/src/console/**'])).toEqual(['web/src/console', 'src/a.ts']);
    expect(() => normalizePaths(['../etc'])).toThrow();
    expect(() => normalizePaths([])).toThrow();
    expect(overlapOf(['web/src/console'], ['web/src/console/Tenants.tsx'])).toEqual(['web/src/console']);
    expect(overlapOf(['web/src/con'], ['web/src/console'])).toEqual([]);
    expect(overlapOf(['CHANGELOG.md', 'src/x.ts'], ['CHANGELOG.md'])).toEqual([]);
  });

  it('inside docs, tests and migrations only the same file conflicts (RT-0393)', () => {
    // The real case that froze the queue: one request declared the whole tree, parking every sibling touching any test.
    expect(overlapOf(['tests/StorePos.Tests'], ['tests/StorePos.Tests/BillingTests.cs'])).toEqual([]);
    expect(overlapOf(['docs'], ['docs/adr/0065-x.md'])).toEqual([]);
    expect(overlapOf(['migrations'], ['migrations/0063_y.sql'])).toEqual([]);
    expect(overlapOf(['test/healthCheck.test.ts'], ['test/workScopes.test.ts'])).toEqual([]);
    // The same file is still a conflict, and ordinary source trees are unchanged.
    expect(overlapOf(['docs/adr/0065-x.md'], ['docs/adr/0065-x.md'])).toEqual(['docs/adr/0065-x.md']);
    expect(overlapOf(['src/StorePos.Core/Billing'], ['src/StorePos.Core/Billing/Pay.cs'])).toEqual(['src/StorePos.Core/Billing']);
  });

  it('lets disjoint scopes go on and parks the later of two overlapping ones until the first is delivered', async () => {
    const { env, a, b } = await twoSessions();
    expect(await declare(env, a.pass.token, ['web/src/console'])).toMatchObject({ conflict: false, siblings: [] });
    expect(await declare(env, b.pass.token, ['src/Platform'])).toMatchObject({ conflict: false, siblings: [{ code: a.code }] });
    const parked = await declare(env, b.pass.token, ['src/Platform', 'web/src/console/Tenants.tsx']);
    expect(parked).toMatchObject({ conflict: true, with: a.code, overlap: ['web/src/console'] });
    const waiter = await getRequest(ctxOf(env, OWNER), Number(b.code.slice(3)));
    expect(waiter).toMatchObject({ waiting_on: 'hub', claimed_by: '' });
    expect(waiter.waiting_note).toContain(a.code);
    // Its pass is closed, and the hub does not hand it out while it waits.
    expect(await declare(env, b.pass.token, ['src/Platform'])).toHaveProperty('error');
    expect(await dispatchNext(env, none)).toMatchObject({ state: 'idle' });
    await act(ctxOf(env, OWNER), Number(a.code.slice(3)), 'deliver', {
      solution: 'Đã sửa bộ lọc trạng thái.', result: 'Bộ lọc chạy đúng trên console.', verification: 'Nơi kiểm tra: pda.example.com, lọc All trả đủ tenant.' + COVERS,
    } as never);
    const back = await dispatchNext(env, none, Date.now() + 1000);
    expect(back).toMatchObject({ state: 'work', code: b.code });
  });

  it('frees a yielded sibling when the first parks for long, answered by a machine (RT-0503, RT-1598)', async () => {
    const { env, a, b } = await twoSessions();
    await declare(env, a.pass.token, ['web/src/console']);
    expect(await declare(env, b.pass.token, ['web/src/console/Tenants.tsx'])).toMatchObject({ conflict: true });
    await setWaiting(ctxOf(env, AGENT), Number(a.code.slice(3)), {
      waiting_on: 'scheduled', note: 'Chờ cửa hàng ứng dụng duyệt bản mới.', resume_at: new Date(Date.now() + 5 * 3600_000).toISOString(),
    });
    const waiter = await getRequest(ctxOf(env, OWNER), Number(b.code.slice(3)));
    expect(waiter).toMatchObject({ waiting_on: 'scheduled', waiting_blocked_by: null });
    expect(waiter.events.find((e) => e.kind === 'answered')).toMatchObject({ actor: 'Hệ thống (mở khoá tự động)', actor_kind: 'owner' });
  });

  it('when both declare overlapping scopes, only the later one yields', async () => {
    const { env, a, b } = await twoSessions();
    const [first, second] = await Promise.all([declare(env, a.pass.token, ['src']), declare(env, b.pass.token, ['src/x.ts'])]);
    expect([first.conflict, second.conflict].filter(Boolean)).toHaveLength(1);
  });
});
