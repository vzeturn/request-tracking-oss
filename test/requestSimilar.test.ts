import { describe, expect, it } from 'vitest';
import type { Actor, Env } from '../src/env';
import { TOOLS } from '../src/mcp/tools';
import { similarRequests, withSimilar, wordOverlap } from '../src/services/requestSimilar';
import { createRequest } from '../src/services/requests';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// RT-1688 slices 3 and 4: look-alike requests for the intake's duplicate warning and the find_similar_requests tool.
const SR_PARTNER: Actor = { kind: 'partner', id: 'chi@sr.vn', name: 'Chi (SR)', source: 'web', org: 'sr' };
const BLANK = { business_reason: '', expected_behavior: '', acceptance_criteria: '' };
const make = async (env: Env, actor: Actor, title: string, project_id = 'pad-order') =>
  (await createRequest(ctxOf(env, actor), { ...FEATURE, ...BLANK, project_id, title, description: 'Mô tả đủ dài cho yêu cầu thử nghiệm này.' })).id;

async function seed(env: Env) {
  return {
    printer: await make(env, PARTNER, 'Máy in bếp không in được phiếu'),
    invoice: await make(env, PARTNER, 'Xuất hoá đơn điện tử cho khách đoàn'),
    other: await make(env, OWNER, 'Máy in bếp không in được phiếu ở kho', 'site-backup'),
  };
}

describe('wordOverlap', () => {
  it('ignores accents, case and đ', () => {
    expect(wordOverlap('Máy in bếp', 'may in bep')).toBe(1);
    expect(wordOverlap('ĐƯỜNG truyền', 'duong truyen')).toBe(1);
    expect(wordOverlap('máy in bếp', 'hoá đơn điện tử')).toBe(0);
    expect(wordOverlap('', 'máy in')).toBe(0);
  });
});

describe('similarRequests', () => {
  it('finds a request with a look-alike title, typed without accents', async () => {
    const env = testEnv();
    const s = await seed(env);
    const hits = await similarRequests(ctxOf(env, PARTNER), { text: 'may in bep khong in duoc' });
    expect(hits.map((h) => h.id)).toEqual([s.printer]);
    expect(hits[0]).toMatchObject({ code: expect.stringMatching(/^RT-/), title: 'Máy in bếp không in được phiếu', project_id: 'pad-order' });
    expect(hits[0]!.similarity).toBeGreaterThanOrEqual(0.5);
  });

  it('keeps nothing when only a word or two is shared', async () => {
    const env = testEnv();
    await seed(env);
    expect(await similarRequests(ctxOf(env, PARTNER), { text: 'Máy tính tiền bị treo khi thanh toán thẻ' })).toEqual([]);
    expect(await similarRequests(ctxOf(env, PARTNER), { text: ' "*( ' })).toEqual([]);
  });

  it('never shows a partner another organisation\'s request; the owner sees both', async () => {
    const env = testEnv();
    const s = await seed(env);
    const text = 'Máy in bếp không in được phiếu ở kho';
    expect((await similarRequests(ctxOf(env, PARTNER), { text })).map((h) => h.id)).toEqual([s.printer]);
    expect((await similarRequests(ctxOf(env, SR_PARTNER), { text })).map((h) => h.id)).toEqual([s.other]);
    expect((await similarRequests(ctxOf(env, OWNER), { text })).map((h) => h.id)).toEqual([s.other, s.printer]);
  });

  it('honours project, exclude_id, min and the intake_similar_min setting', async () => {
    const env = testEnv();
    const s = await seed(env);
    const owner = ctxOf(env, OWNER);
    const text = 'Máy in bếp không in được phiếu';
    expect((await similarRequests(owner, { text, project: 'site-backup' })).map((h) => h.id)).toEqual([s.other]);
    expect((await similarRequests(owner, { text, exclude_id: s.printer })).map((h) => h.id)).toEqual([s.other]);
    expect((await similarRequests(owner, { text: 'máy in', min: 0.2 })).length).toBe(2);
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('intake_similar_min', '0.95', '2026-11-30T00:00:00Z')").run();
    expect((await similarRequests(owner, { text })).map((h) => h.id)).toEqual([s.printer]);
  });
});

describe('withSimilar (chat drafts)', () => {
  it('marks an open draft that repeats an existing request and leaves the others alone', async () => {
    const env = testEnv();
    const s = await seed(env);
    const views = await withSimilar(ctxOf(env, PARTNER), [
      { key: 'a', draft: { title: 'Máy in bếp không in được', project_id: 'pad-order' }, request: null },
      { key: 'b', draft: { title: 'Thêm báo cáo doanh thu theo giờ', project_id: 'pad-order' }, request: null },
      { key: 'c', draft: { title: 'Máy in bếp không in được', project_id: 'pad-order' }, request: { id: 1, code: 'RT-0001' } },
      { key: 'd', draft: { title: '', project_id: '' }, request: null },
    ]);
    expect((views[0] as { similar?: Array<{ id: number }> }).similar?.map((r) => r.id)).toEqual([s.printer]);
    for (const view of views.slice(1)) expect('similar' in view).toBe(false);
  });
});

describe('find_similar_requests (MCP)', () => {
  it('answers the hub with look-alike requests and their similarity', async () => {
    const env = testEnv();
    const s = await seed(env);
    const tool = TOOLS.find((t) => t.name === 'find_similar_requests')!;
    const out = await tool.run(ctxOf(env, OWNER), { text: 'may in bep khong in duoc phieu', exclude_id: `RT-${s.other}` }) as Array<{ id: number; similarity: number }>;
    expect(out.map((r) => r.id)).toEqual([s.printer]);
    expect(out[0]!.similarity).toBe(1);
  });
});
