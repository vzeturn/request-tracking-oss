import { beforeAll, describe, expect, it } from 'vitest';
import { countRequests, createRequest, listRequestsPage } from '../src/services/requests';
import { FEATURE, OWNER, ctxOf, testEnv , approveIfPending } from './d1';

const env = testEnv();
const ctx = ctxOf(env, OWNER);

async function drain(filter: Parameters<typeof listRequestsPage>[1], limit: number): Promise<{ sizes: number[]; ids: number[] }> {
  const sizes: number[] = [];
  const ids: number[] = [];
  let cursor: string | undefined;
  do {
    const page = await listRequestsPage(ctx, filter, { limit, cursor });
    sizes.push(page.items.length);
    ids.push(...page.items.map((r) => r.id));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return { sizes, ids };
}

describe('request list paging', () => {
  beforeAll(async () => {
    for (let i = 0; i < 230; i++) await createRequest(ctx, { ...FEATURE, title: `Yêu cầu số ${i} cho danh sách dài` });
    // Many rows share one timestamp, so the id has to break ties.
    await env.DB.prepare("UPDATE requests SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id % 3 = 0").run();
    await env.DB.prepare("UPDATE requests SET status = 'rejected' WHERE id % 5 = 0").run();
  }, 60_000);

  it('pages 230 requests by 50 with no duplicate and no gap', async () => {
    const { sizes, ids } = await drain({}, 50);
    expect(sizes).toEqual([50, 50, 50, 50, 30]);
    expect(new Set(ids).size).toBe(230);
    const { results } = await env.DB.prepare('SELECT id FROM requests ORDER BY updated_at DESC, id DESC').all<{ id: number }>();
    expect(ids).toEqual(results.map((r) => r.id));
  });

  it('defaults to 50 and caps the page at 100', async () => {
    expect((await listRequestsPage(ctx, {}, {})).items).toHaveLength(50);
    expect((await listRequestsPage(ctx, {}, { limit: 500 })).items).toHaveLength(100);
  });

  it('applies filters before paging', async () => {
    const { ids } = await drain({ status: ['rejected'] }, 20);
    expect(ids).toHaveLength(46);
    const found = await drain({ q: 'số 17 ' }, 5);
    expect(found.ids).toHaveLength(1);
  });

  it('refuses a cursor it did not issue', async () => {
    await expect(listRequestsPage(ctx, {}, { cursor: '%%%' })).rejects.toMatchObject({ status: 400 });
    await expect(listRequestsPage(ctx, {}, { cursor: btoa('[1,2]') })).rejects.toMatchObject({ status: 400 });
  });
});

describe('request list counts and state filters', () => {
  it('counts by status and shown wait, and filters by state, tenant and id prefix', async () => {
    const env2 = testEnv();
    const c = ctxOf(env2, OWNER);
    const a = await createRequest(c, FEATURE);
    const b = await createRequest(c, FEATURE);
    await env2.DB.prepare("UPDATE requests SET status = 'in_progress', waiting_on = 'owner' WHERE id = ?").bind(b.id).run();
    const counts = await countRequests(c);
    expect(counts.find((x) => x.status === 'approved')?.n).toBe(1);
    expect(counts.find((x) => x.status === 'in_progress' && x.waiting_on === 'owner')?.n).toBe(1);
    const waiting = await listRequestsPage(c, { states: ['in_progress:owner'] }, {});
    expect(waiting.items.map((r) => r.id)).toEqual([b.id]);
    expect((await listRequestsPage(c, { states: ['approved', 'in_progress:partner'] }, {})).items.map((r) => r.id)).toEqual([a.id]);
    expect((await listRequestsPage(c, { tenant: 'platform' }, {})).items).toHaveLength(2);
    expect((await listRequestsPage(c, { tenant: 'nobody' }, {})).items).toHaveLength(0);
    expect((await listRequestsPage(c, { q: `RT-${b.id}` }, {})).items.map((r) => r.id)).toContain(b.id);
  });
});
