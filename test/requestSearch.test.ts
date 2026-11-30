import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { AppError, type Actor, type Env } from '../src/env';
import { api } from '../src/routes/api';
import { fetchHits, fuseRanks, rankByKeywords, searchRequests, type Ranker } from '../src/services/requestSearch';
import { ftsListMatch, ftsPhrase, searchTokens, snippetOf } from '../src/services/requestSearchQuery';
import { createRequest, listRequests, listRequestsPage } from '../src/services/requests';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// scripts/search-index.mjs is plain ESM without types.
const indexScript: any = await import('../scripts/search-index.mjs');

// RT-1688 slice 1 (ADR 0174): keyword search over requests with FTS5, accent-insensitive, inside the caller's organisation.
const SR_PARTNER: Actor = { kind: 'partner', id: 'chi@sr.vn', name: 'Chi (SR)', source: 'web', org: 'sr' };
const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (s: string) => void; prepare: (s: string) => { run: (...a: unknown[]) => { lastInsertRowid: number | bigint }; all: (...a: unknown[]) => unknown[] } } }).raw;
const sql = (env: Env, text: string, ...args: unknown[]) => raw(env).prepare(text).run(...args);
const BLANK = { business_reason: '', expected_behavior: '', acceptance_criteria: '' };

async function seed(env: Env) {
  const make = async (actor: Actor, title: string, description: string, project_id = 'pad-order') =>
    (await createRequest(ctxOf(env, actor), { ...FEATURE, ...BLANK, project_id, title, description })).id;
  return {
    printer: await make(PARTNER, 'Máy in bếp không in được', 'Sau 22h phiếu chế biến không ra ở trạm nóng.'),
    line: await make(PARTNER, 'Mất kết nối quầy thu ngân', 'Đường truyền chập chờn làm đứt phiên đăng nhập.'),
    invoice: await make(PARTNER, 'Xuất hoá đơn điện tử', 'Cần xuất hoá đơn cho khách đoàn, không liên quan thiết bị.'),
    mention: await make(PARTNER, 'Báo cáo cuối ca', 'Số liệu lệch khi máy in hết giấy giữa ca.'),
    other: await make(OWNER, 'Máy in mã vạch của tổ chức khác', 'Máy in tem ở kho sao lưu bị kẹt.', 'site-backup'),
  };
}
const ids = async (env: Env, actor: Actor, query: string, opts: Parameters<typeof searchRequests>[2] = {}) =>
  (await searchRequests(ctxOf(env, actor), query, opts)).map((h) => h.id);

describe('FTS query building (pure)', () => {
  it('folds accents, case and đ, and keeps only letter and digit tokens', () => {
    expect(searchTokens('Máy IN  đường-truyền #42')).toEqual(['may', 'in', 'duong', 'truyen', '42']);
    expect(searchTokens('ĐƯỜNG')).toEqual(['duong']);
    expect(searchTokens('ma\u0301y')).toEqual(['may']);
    expect(searchTokens(' "*^:(){}- ')).toEqual([]);
    expect(searchTokens(Array.from({ length: 30 }, (_, i) => `w${i}`).join(' '))).toHaveLength(12);
  });

  it('quotes every token and never passes an operator through', () => {
    expect(ftsPhrase('may in', { prefix: true })).toBe('"may" "in"*');
    expect(ftsPhrase('may in')).toBe('"may" "in"');
    expect(ftsPhrase('may in', { mode: 'any' })).toBe('"may" OR "in"');
    expect(ftsPhrase('a" OR title:x NEAR(b c) *')).toBe('"a" "or" "title" "x" "near" "b" "c"');
    expect(ftsPhrase('"*"')).toBeNull();
    expect(ftsListMatch([{ text: '%', prefix: false }])).toBeNull();
    expect(ftsListMatch([{ text: 'hoá đơn', prefix: true }, { text: '_', prefix: false }, { text: 'invoice', prefix: false }])).toEqual({
      all: '("hoa" "don"*) OR ("invoice")', title: '{code title} : (("hoa" "don"*) OR ("invoice"))', used: [true, false, true],
    });
  });

  it('cuts the snippet around the hit in the original spelling', () => {
    const long = `${'Mở đầu dài dòng. '.repeat(8)}Đường truyền chập chờn ở quầy. ${'Phần sau. '.repeat(30)}`;
    const snippet = snippetOf(['', long], ['duong']);
    expect(snippet).toContain('Đường truyền chập chờn');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(182);
    expect(snippetOf(['Không có từ đó ở đây'], ['zzz'])).toBe('Không có từ đó ở đây');
    expect(snippetOf(['', ''], ['a'])).toBe('');
  });

  it('fuses ranked lists by reciprocal rank', () => {
    const fused = fuseRanks([[{ id: 1, score: 9 }, { id: 2, score: 8 }, { id: 3, score: 1 }], [{ id: 2, score: 0.9 }, { id: 4, score: 0.5 }]]);
    expect(fused.map((r) => r.id)).toEqual([2, 1, 4, 3]);
    expect(fused[0]?.score).toBeCloseTo(1 / 62 + 1 / 61, 10);
    expect(fuseRanks([])).toEqual([]);
  });
});

describe('keyword search over requests (FTS5)', () => {
  it('finds Vietnamese with and without accents, in any case and in decomposed form', async () => {
    const env = testEnv();
    const s = await seed(env);
    for (const query of ['máy in', 'may in', 'MÁY IN', 'May In', 'ma\u0301y in']) {
      expect((await ids(env, PARTNER, query)).sort(), query).toEqual([s.printer, s.mention].sort());
    }
    expect(await ids(env, PARTNER, 'hoa don dien tu')).toEqual([s.invoice]);
    expect(await ids(env, PARTNER, 'hoá đơn điện tử')).toEqual([s.invoice]);
  });

  it('treats đ and d as the same letter on both sides', async () => {
    const env = testEnv();
    const s = await seed(env);
    for (const query of ['duong truyen', 'đường truyền', 'Đường Truyền', 'DUONG TRUYEN', 'dang nhap', 'đăng nhập']) {
      expect(await ids(env, PARTNER, query), query).toEqual([s.line]);
    }
  });

  it('matches the last word as a prefix while it is still being typed', async () => {
    const env = testEnv();
    const s = await seed(env);
    expect(await ids(env, PARTNER, 'hoa do')).toEqual([s.invoice]);
    expect(await ids(env, PARTNER, 'thu ng')).toEqual([s.line]);
    // A finished word (trailing space) is matched whole; an earlier word is never a prefix.
    expect(await ids(env, PARTNER, 'hoa do ')).toEqual([]);
    expect(await ids(env, PARTNER, 'ho don')).toEqual([]);
  });

  it('ranks a title hit above a description hit and returns code, status, snippet and a falling score', async () => {
    const env = testEnv();
    const s = await seed(env);
    const hits = await searchRequests(ctxOf(env, PARTNER), 'may in');
    expect(hits.map((h) => h.id)).toEqual([s.printer, s.mention]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(hits[0]).toMatchObject({ code: `RT-${String(s.printer).padStart(4, '0')}`, title: 'Máy in bếp không in được', project_id: 'pad-order', status: 'submitted' });
    expect(hits[1]!.snippet).toContain('máy in hết giấy');
    expect(await ids(env, PARTNER, 'may in', { limit: 1 })).toEqual([s.printer]);
    expect(await ids(env, PARTNER, 'may in', { exclude_id: s.printer })).toEqual([s.mention]);
    expect(await ids(env, PARTNER, 'may in', { status: ['approved'] })).toEqual([]);
    // 'any' widens: one word is enough.
    expect((await ids(env, PARTNER, 'may zzz')).length).toBe(0);
    expect((await ids(env, PARTNER, 'may zzz', { mode: 'any' })).sort()).toEqual([s.printer, s.mention].sort());
  });

  it('puts the request a typed code names first', async () => {
    const env = testEnv();
    const s = await seed(env);
    expect((await ids(env, PARTNER, `RT-${String(s.invoice).padStart(4, '0')}`))[0]).toBe(s.invoice);
    expect((await ids(env, PARTNER, String(s.line)))[0]).toBe(s.line);
  });

  it('takes quotes, operators, NEAR, column filters and * as plain text, never as MATCH syntax', async () => {
    const env = testEnv();
    const s = await seed(env);
    const hostile = ['"', '""', '"may', 'may"in', '*', 'may*', '^may', '(', ')', 'may AND', 'NOT may', 'may OR zzz', 'NEAR(may in)', 'NEAR(may in, 5)',
      'title: may', '{title} : may', 'title : may', 'may -in', "'; DROP TABLE requests; --", '\\', 'a:b:c', 'may\u0000in', '%', '_', '-', '+ +'];
    for (const query of hostile) {
      await expect(searchRequests(ctxOf(env, PARTNER), query), query).resolves.toBeInstanceOf(Array);
      await expect(listRequests(ctxOf(env, PARTNER), { q: query, terms: [query] }), query).resolves.toBeInstanceOf(Array);
    }
    // Operators are words: "may OR zzz" needs all three words, NEAR is the word "near", a column filter is two words.
    expect(await ids(env, PARTNER, 'may OR zzz')).toEqual([]);
    expect(await ids(env, PARTNER, 'NEAR(may in)')).toEqual([]);
    expect(await ids(env, PARTNER, 'description: may')).toEqual([]);
    expect(await ids(env, PARTNER, 'NOT may')).toEqual([]);
    // Punctuation only separates: these still find the printer request.
    expect((await ids(env, PARTNER, '"may" (in)*')).sort()).toEqual([s.printer, s.mention].sort());
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM requests').all()).toEqual([expect.objectContaining({ n: 5 })]);
    await expect(searchRequests(ctxOf(env, PARTNER), 'x'.repeat(201))).rejects.toBeInstanceOf(AppError);
    expect(await searchRequests(ctxOf(env, PARTNER), '   ')).toEqual([]);
  });

  it('follows updates and deletes of a request', async () => {
    const env = testEnv();
    const s = await seed(env);
    sql(env, "UPDATE requests SET title = 'Đổi tên: lò nướng báo lỗi' WHERE id = ?", s.printer);
    expect(await ids(env, PARTNER, 'may in')).toEqual([s.mention]);
    expect(await ids(env, PARTNER, 'lo nuong')).toEqual([s.printer]);
    // A solved request is found by its solution and result.
    sql(env, "UPDATE requests SET solution = 'Thay cáp tín hiệu và cập nhật firmware', result = 'Đã chạy ổn định' WHERE id = ?", s.line);
    expect(await ids(env, PARTNER, 'cap tin hieu')).toEqual([s.line]);
    expect(await ids(env, PARTNER, 'on dinh')).toEqual([s.line]);
    // An update that touches no text keeps exactly one index row per request.
    sql(env, "UPDATE requests SET status = 'approved', updated_at = '2026-11-30T00:00:00.000Z' WHERE id = ?", s.line);
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM requests_fts').all()).toEqual([expect.objectContaining({ n: 5 })]);
    const gone = Number(sql(env, "INSERT INTO requests (project_id, type, title, priority, description, requester_email, requester_name, created_at, updated_at) VALUES ('pad-order', 'bug', 'Tủ đông rò điện', 'high', 'x', 'an@acme.example', 'An', '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z')").lastInsertRowid);
    expect(await ids(env, PARTNER, 'tu dong')).toEqual([gone]);
    sql(env, 'DELETE FROM requests WHERE id = ?', gone);
    expect(await ids(env, PARTNER, 'tu dong')).toEqual([]);
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM requests_fts').all()).toEqual([expect.objectContaining({ n: 5 })]);
  });

  it('never gives a partner of organisation A a request of organisation B', async () => {
    const env = testEnv();
    const s = await seed(env);
    const acme = ctxOf(env, PARTNER);
    const sr = ctxOf(env, SR_PARTNER);
    // The owner sees both organisations; each partner only their own.
    expect((await ids(env, OWNER, 'may in')).sort()).toEqual([s.printer, s.mention, s.other].sort());
    expect(await ids(env, PARTNER, 'may in')).not.toContain(s.other);
    expect(await ids(env, SR_PARTNER, 'may in')).toEqual([s.other]);
    // Words that exist only in the other organisation's request find nothing, also in 'any' mode and by prefix.
    for (const query of ['ma vach', 'to chuc khac', 'kho sao luu', 'tem']) {
      expect(await ids(env, PARTNER, query), query).toEqual([]);
      expect((await listRequests(acme, { q: query, terms: [query] })).map((r) => r.id), query).toEqual([]);
      expect((await listRequestsPage(acme, { q: query }, {})).items, query).toEqual([]);
    }
    expect(await ids(env, PARTNER, 'vạch tem ', { mode: 'any' })).toEqual([]);
    expect(await ids(env, OWNER, 'vạch tem ', { mode: 'any' })).toEqual([s.other]);
    // Asking for the other project, or naming the request by code or number, yields nothing either.
    expect(await ids(env, PARTNER, 'may in', { project: 'site-backup' })).toEqual([]);
    expect(await ids(env, PARTNER, `RT-${String(s.other).padStart(4, '0')}`)).toEqual([]);
    expect(await ids(env, PARTNER, String(s.other))).not.toContain(s.other);
    // Each stage is scoped by itself: the ranker, and the fetch even when a ranker hands it a foreign id.
    expect((await rankByKeywords(acme, 'may in', {})).map((r) => r.id)).not.toContain(s.other);
    expect(await fetchHits(acme, [{ id: s.other, score: 1 }], 'may in')).toEqual([]);
    const leaky: Ranker = async () => [{ id: s.other, score: 9 }, { id: s.printer, score: 1 }];
    expect((await searchRequests(acme, 'may in', {}, [leaky])).map((h) => h.id)).toEqual([s.printer]);
    expect((await searchRequests(acme, 'may in', {}, [rankByKeywords, leaky])).map((h) => h.id)).not.toContain(s.other);
    expect((await ids(env, SR_PARTNER, 'hoa don'))).toEqual([]);
    expect(await fetchHits(sr, [{ id: s.printer, score: 1 }], 'may in')).toEqual([]);
  });

  it('answers the list filter from the index: accents optional, title hits first, solved text included', async () => {
    const env = testEnv();
    const s = await seed(env);
    const list = async (q: string) => (await listRequests(ctxOf(env, PARTNER), { q })).map((r) => r.id);
    expect(await list('may in')).toEqual([s.printer, s.mention]);
    expect(await list('duong truyen')).toEqual([s.line]);
    expect(await list('hoa do')).toEqual([s.invoice]);
    expect((await listRequestsPage(ctxOf(env, PARTNER), { q: 'may in' }, { limit: 1 })).items.map((r) => r.id)).toEqual([s.printer]);
    expect((await listRequests(ctxOf(env, PARTNER), { q: 'zzz', terms: ['đường truyền'] })).map((r) => r.id)).toEqual([s.line]);
  });

  it('falls back to the LIKE path while the index is dropped, and the migration rebuilds it', async () => {
    const env = testEnv();
    const s = await seed(env);
    raw(env).exec(indexScript.DROP_SQL);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // LIKE is accent-sensitive and reads title and description only: the accented text is still found, nothing throws.
      expect((await listRequests(ctxOf(env, PARTNER), { q: 'máy in' })).map((r) => r.id)).toEqual([s.printer, s.mention]);
      expect(await listRequests(ctxOf(env, PARTNER), { q: 'may in' })).toEqual([]);
      expect((await listRequestsPage(ctxOf(env, PARTNER), { q: 'máy in' }, {})).items.map((r) => r.id)).toEqual([s.printer, s.mention]);
      expect(await ids(env, PARTNER, 'Máy in')).toEqual([s.printer, s.mention]);
      expect(await ids(env, PARTNER, 'Máy in')).not.toContain(s.other);
      expect(logged.mock.calls.some((call) => String(call[0]).includes('request_search_fts_unavailable'))).toBe(true);
      // Writes go on without the triggers.
      sql(env, "UPDATE requests SET title = 'Máy in quầy bar' WHERE id = ?", s.mention);
    } finally {
      logged.mockRestore();
    }
    raw(env).exec(readFileSync(new URL(`../${indexScript.REBUILD_FILE}`, import.meta.url), 'utf8'));
    expect(await ids(env, PARTNER, 'quay bar')).toEqual([s.mention]);
    // Re-running it on a live index changes nothing.
    raw(env).exec(readFileSync(new URL(`../${indexScript.REBUILD_FILE}`, import.meta.url), 'utf8'));
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM requests_fts').all()).toEqual([expect.objectContaining({ n: 5 })]);
  });

  it('plans an export around virtual tables', () => {
    expect(indexScript.exportPlan([])).toEqual({ drop: false, unknown: [] });
    expect(indexScript.exportPlan(['requests_fts'])).toEqual({ drop: true, unknown: [] });
    expect(indexScript.exportPlan(['requests_fts', 'other_fts'])).toEqual({ drop: true, unknown: ['other_fts'] });
    expect(indexScript.rebuildArgs('rt-db')).toContain('--file=migrations/0153_request_search_fts.sql');
  });
});

describe('GET /api/search', () => {
  const app = () => {
    const hono = new Hono<{ Bindings: Env }>();
    hono.onError((error, c) => c.json({ code: error instanceof AppError ? error.code : String(error) }, error instanceof AppError ? (error.status as 400) : 500));
    hono.route('/', api);
    return hono;
  };

  it('returns ranked hits and refuses a bad limit', async () => {
    const env = testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com', OWNER_EMAILS: 'owner@example.com' });
    const s = await seed(env);
    const res = await app().request(`/search?q=${encodeURIComponent('duong truyen')}&limit=5`, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const body = await res.json() as { hits: Array<{ id: number; snippet: string }> };
    expect(body.hits.map((h) => h.id)).toEqual([s.line]);
    expect(body.hits[0]!.snippet).toContain('Đường truyền chập chờn');
    expect((await app().request('/search?q=may&limit=abc', {}, env)).status).toBe(400);
    expect(await (await app().request('/search', {}, env)).json()).toEqual({ hits: [] });
  });
});
