import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateHttp, extractChecks, mutationOf, parseNumber, playwrightScript, resolveTarget, splitUrl, validateHttpSpec,
  type HttpProbeSpec, type PlaywrightSpec,
} from '../src/services/acceptanceChecks';
import { acceptanceEvidence, generateChecks, listChecks, projectHosts, runChecks, UI_SWEEP_RERUN_MS } from '../src/services/acceptanceRunner';
import { ACCEPTANCE_TOOLS } from '../src/mcp/acceptanceTools';
import { TOOLS } from '../src/mcp/tools';
import { deliveryStatement } from '../src/services/evidenceDelivery';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import type { Env } from '../src/env';
import { decodePayload } from '../src/services/evidenceSign';
import { AGENT, FEATURE, OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

const HOSTS = ['pda.example.com'];
const http = (text: string, hosts = HOSTS) => extractChecks(text, hosts).checks.filter((c) => c.kind === 'http_probe').map((c) => c.spec as HttpProbeSpec);
const only = (text: string, hosts = HOSTS): HttpProbeSpec => {
  const specs = http(text, hosts);
  expect(specs, text).toHaveLength(1);
  return specs[0] as HttpProbeSpec;
};
const reasonOf = (text: string, hosts = HOSTS): string => extractChecks(text, hosts).unchecked[0]?.reason ?? '';

afterEach(() => vi.unstubAllGlobals());

describe('URL cutting and same-host rule', () => {
  it('cuts URLs out of prose with balanced brackets, no trailing punctuation', () => {
    const rows: Array<[string, string | null, string]> = [
      ['https://pda.example.com/a.', 'https://pda.example.com/a', '.'],
      ['https://pda.example.com/a),', 'https://pda.example.com/a', '),'],
      ['https://pda.example.com/wiki/A_(b)).', 'https://pda.example.com/wiki/A_(b)', ').'],
      ['https://pda.example.com/a](https://pda.example.com/a)', 'https://pda.example.com/a', '](https://pda.example.com/a)'],
      ['https://pda.example.com/a?x=1&y=2?!', 'https://pda.example.com/a?x=1&y=2', '?!'],
      ['https://pda.example.com/a(b', null, 'https://pda.example.com/a(b'],
      ['https://pda.example.com/q?a[]=1&a[]=2', 'https://pda.example.com/q?a[]=1&a[]=2', ''],
    ];
    for (const [raw, url, rest] of rows) {
      const got = splitUrl(raw);
      expect(got.url, raw).toBe(url);
      if (url !== null) expect(got.rest, raw).toBe(rest);
    }
  });

  it('resolves paths without doubling slashes or breaking the query string, and refuses other hosts', () => {
    expect(resolveTarget('/api/x?a=1&b=2', HOSTS)).toEqual({ url: 'https://pda.example.com/api/x?a=1&b=2', host: 'pda.example.com' });
    expect(resolveTarget('/a//b', HOSTS)).toMatchObject({ url: 'https://pda.example.com/a//b' });
    expect(resolveTarget('https://PDA.example.com/x#frag', HOSTS)).toEqual({ url: 'https://pda.example.com/x', host: 'pda.example.com' });
    const refused: Array<[string, string]> = [
      ['//evil.com/x', 'malformed_url'], ['/\\evil.com', 'malformed_url'], ['https://evil.com/x', 'foreign_host'],
      ['https://pda.example.com.evil.com/x', 'foreign_host'], ['https://evil.com@pda.example.com/x', 'credentials_in_url'],
      ['http://pda.example.com/x', 'not_https'], ['https://pda.example.com:8443/x', 'foreign_host'], ['not a url', 'malformed_url'],
    ];
    for (const [raw, reason] of refused) expect(resolveTarget(raw, HOSTS), raw).toEqual({ reason });
    expect(resolveTarget('/x', [])).toEqual({ reason: 'no_project_url' });
  });
});

describe('criteria to http_probe', () => {
  it('reads status and quoted body from one sentence', () => {
    expect(only('Trang https://pda.example.com/login trả về 200 và hiển thị "Đăng nhập".')).toEqual({
      method: 'GET', url: 'https://pda.example.com/login', expect_status: 200, negate_status: false, expect_body_contains: 'Đăng nhập', negate_body: false,
    });
    expect(only('GET /api/health returns 200 OK')).toMatchObject({ url: 'https://pda.example.com/api/health', expect_status: 200, negate_status: false });
  });

  it('inverts the expectation per clause, in Vietnamese and English', () => {
    expect(only('GET /api/health không phải 500.')).toMatchObject({ expect_status: 500, negate_status: true });
    expect(only('Trang https://pda.example.com/a không trả về 404.')).toMatchObject({ expect_status: 404, negate_status: true });
    expect(only('The endpoint /api/orders must not return 500.')).toMatchObject({ expect_status: 500, negate_status: true });
    expect(only('The page https://pda.example.com/pricing must not contain "Error" and returns 200.')).toMatchObject({
      expect_status: 200, negate_status: false, expect_body_contains: 'Error', negate_body: true,
    });
    expect(only('Trang https://pda.example.com/pricing trả 200 và không chứa "Lỗi hệ thống".')).toMatchObject({
      expect_status: 200, negate_status: false, expect_body_contains: 'Lỗi hệ thống', negate_body: true,
    });
    // a negation word inside the quoted text is text, not a negation
    expect(only('Trang https://pda.example.com/a hiển thị "Không tìm thấy" và trả 200.')).toMatchObject({
      negate_body: false, negate_status: false, expect_body_contains: 'Không tìm thấy',
    });
  });

  it('never carries a negation into another sentence', () => {
    const both = http('Trang https://pda.example.com/a trả 200. Không trả 404.');
    expect(both.map((s) => [s.expect_status, s.negate_status])).toEqual([[200, false], [404, true]]);
    expect(only('Không phải trang lỗi. Trang https://pda.example.com/a trả 200.')).toMatchObject({ expect_status: 200, negate_status: false });
    // a sentence naming a refused URL does not inherit the earlier sentence's target
    const out = extractChecks('Mở https://pda.example.com/a. Trang https://evil.com/b trả 200.', HOSTS);
    expect(out.checks).toHaveLength(0);
    expect(out.unchecked[0]?.reason).toBe('foreign_host');
  });

  it('keeps URLs whole: dots, `//`, query strings, brackets and markdown links', () => {
    expect(only('Mở https://pda.example.com/a.b. Phải trả 200.')).toMatchObject({ url: 'https://pda.example.com/a.b', expect_status: 200 });
    expect(only('Mở https://pda.example.com//a//b?x=1&y=2 trả 200')).toMatchObject({ url: 'https://pda.example.com//a//b?x=1&y=2' });
    expect(only('Xem (https://pda.example.com/wiki/A_(b)) trả 200')).toMatchObject({ url: 'https://pda.example.com/wiki/A_(b)' });
    expect(only('Xem [docs](https://pda.example.com/docs) trả 200')).toMatchObject({ url: 'https://pda.example.com/docs' });
    expect(only('Mở `/reports?month=2026-11` trả 200')).toMatchObject({ url: 'https://pda.example.com/reports?month=2026-11' });
    expect(only('Số 1,234 đơn: https://pda.example.com/a trả 200')).toMatchObject({ expect_status: 200 });
  });

  it('lists what it cannot check, with a reason, instead of dropping it', () => {
    const cases: Array<[string, string]> = [
      ['Trang https://evil.com/x trả 200', 'foreign_host'],
      ['Trang http://pda.example.com/x trả 200', 'not_https'],
      ['Trang https://user:pw@pda.example.com/x trả 200', 'credentials_in_url'],
      ['Trang https://pda.example.com/a(b trả 200', 'malformed_url'],
      ['Trang https://pda.example.com.evil.com/x trả 200', 'foreign_host'],
      ['POST /api/orders trả 201', 'mutating_method'],
      ['DELETE /api/orders/1 trả 204', 'mutating_method'],
      ['Trang https://pda.example.com/a không được không trả 200', 'ambiguous_negation'],
      ['Trang https://pda.example.com/a trả 200 hoặc 301', 'ambiguous_status'],
      ['Giao diện đẹp và dễ dùng', 'no_check_found'],
      ['Trả 200 cho mọi trang', 'no_target'],
      ['GET //evil.com/x trả 200', 'no_target'],
      ['Trang https://pda.example.com/a chạy mượt', 'no_expectation'],
    ];
    for (const [text, reason] of cases) expect(reasonOf(text), text).toBe(reason);
    expect(reasonOf('Trang https://pda.example.com/a trả 200', [])).toBe('no_project_url');
    const mixed = extractChecks('Trang https://pda.example.com/a trả 200. Giao diện đẹp.\nCảm giác nhanh', HOSTS);
    expect(mixed.checks).toHaveLength(1);
    expect(mixed.partial).toEqual([{ index: 0, sentence: 'Giao diện đẹp.', reason: 'no_expectation' }]);
    expect(mixed.unchecked).toEqual([{ index: 1, criterion: 'Cảm giác nhanh', reason: 'no_check_found' }]);
    const foreign = extractChecks('Mở https://pda.example.com/a và https://evil.com/b trả 200', HOSTS);
    expect(foreign.checks).toHaveLength(1);
    expect(foreign.partial[0]?.reason).toBe('foreign_host');
  });

  it('binds clauses to their own URL and de-duplicates', () => {
    const specs = http('https://pda.example.com/a trả 200, https://pda.example.com/b trả 404');
    expect(specs.map((s) => [s.url, s.expect_status])).toEqual([['https://pda.example.com/a', 200], ['https://pda.example.com/b', 404]]);
    expect(http('Mở https://pda.example.com/a trả 200.\nMở https://pda.example.com/a trả 200.')).toHaveLength(1);
  });
});

describe('criteria to playwright and dl_agent_aggregate', () => {
  it('stores UI steps as data and emits a script whose values cannot break out', () => {
    const out = extractChecks('Mở https://pda.example.com/login, bấm `#submit` và hiển thị "Vui lòng nhập email".', HOSTS);
    const check = out.checks[0];
    expect(check?.kind).toBe('playwright');
    const spec = check?.spec as PlaywrightSpec;
    expect(spec.steps).toEqual([
      { action: 'goto', url: 'https://pda.example.com/login' }, { action: 'click', selector: '#submit' },
      { action: 'expect_text', text: 'Vui lòng nhập email', negate: false },
    ]);
    const hostile: PlaywrightSpec = { url: 'https://pda.example.com/x', steps: [{ action: 'goto', url: 'https://pda.example.com/x' }, { action: 'expect_text', text: '"); process.exit(1); ("\\', negate: true }] };
    const script = playwrightScript(hostile, 'title "with" quotes\n');
    expect(script).toContain('.not.toBeVisible()');
    expect(script).toContain(JSON.stringify('"); process.exit(1); ("\\'));
    expect(script).toContain('test("title \\"with\\" quotes\\n"');
    expect(script.split('\n').filter((l) => l.startsWith('  await'))).toHaveLength(2);
  });

  it('refuses to put secrets into a UI step', () => {
    expect(reasonOf('Mở https://pda.example.com/login, nhập "hunter2" vào `#password`')).toBe('sensitive_input');
  });

  it('reads aggregates only with a quoted name and an explicit operator', () => {
    const agg = (t: string) => extractChecks(t, HOSTS).checks[0]?.spec;
    expect(agg('Aggregate `daily_revenue` của dl-agent phải >= 1,000,000.')).toEqual({ aggregate: 'daily_revenue', op: 'gte', value: 1000000 });
    expect(agg('dl-agent aggregate "orders_count" không được bằng 0')).toEqual({ aggregate: 'orders_count', op: 'ne', value: 0 });
    expect(agg('aggregate `a_b` tối đa 12.5')).toEqual({ aggregate: 'a_b', op: 'lte', value: 12.5 });
    expect(agg('aggregate `a_b` không phải ít nhất 5')).toEqual({ aggregate: 'a_b', op: 'lt', value: 5 });
    expect(reasonOf('dl-agent aggregate `xy_total` hợp lệ')).toBe('no_operator');
    expect(reasonOf('dl-agent aggregate phải >= 5')).toBe('no_aggregate_name');
    expect(parseNumber('1.234,5')).toBe(1234.5);
    expect(parseNumber('1,234.5')).toBe(1234.5);
    expect(parseNumber('12,34')).toBeNaN();
  });
});

describe('evaluation, mutation and spec validation', () => {
  const base: HttpProbeSpec = { method: 'GET', url: 'https://pda.example.com/a', expect_status: 200, negate_status: false, expect_body_contains: 'Hi', negate_body: false };

  it('evaluates both expectations and their negation', () => {
    expect(evaluateHttp(base, { status: 200, body: 'Hi there' }).pass).toBe(true);
    expect(evaluateHttp(base, { status: 500, body: 'Hi' }).reasons).toEqual(['status was 500, expected 200']);
    expect(evaluateHttp({ ...base, negate_body: true }, { status: 200, body: 'Hi' }).pass).toBe(false);
    expect(evaluateHttp({ ...base, expect_status: 404, negate_status: true, expect_body_contains: '' }, { status: 200, body: '' }).pass).toBe(true);
  });

  it('scores mutants: inverted conditions and a degraded response must make the check fail', () => {
    expect(mutationOf(base, { status: 200, body: 'Hi' })).toEqual({ total: 3, caught: 3, survivors: [] });
    // "must not be 500" cannot tell a working page from a dead service (503): the degraded mutant survives
    const weak = mutationOf({ ...base, expect_status: 500, negate_status: true, expect_body_contains: '' }, { status: 200, body: '' });
    expect(weak).toEqual({ total: 2, caught: 1, survivors: ['degraded_response'] });
    const bodyOnly = mutationOf({ ...base, expect_status: null, negate_body: true, expect_body_contains: 'Error' }, { status: 200, body: 'ok' });
    expect(bodyOnly.survivors).toEqual(['degraded_response']);
  });

  it('re-validates a stored spec before it is run', () => {
    expect(validateHttpSpec(base, HOSTS)).toEqual(base);
    const bad: Array<[unknown, RegExp]> = [
      [{ ...base, method: 'POST' }, /GET and HEAD/], [{ ...base, url: 'https://evil.com/a' }, /foreign_host/], [{ ...base, url: '/a' }, /absolute/],
      [{ ...base, expect_status: 99 }, /100-599/], [{ ...base, expect_status: null, expect_body_contains: '' }, /no expectation/],
      [{ ...base, expect_body_contains: 'x' }, /2-200/], [{ ...base, method: 'HEAD' }, /HEAD/], [null, /object/],
    ];
    for (const [spec, message] of bad) expect(validateHttpSpec(spec, HOSTS), String(message)).toMatch(message);
    expect(validateHttpSpec(base, [])).toMatch(/no_project_url/);
  });
});

// ---------- database-backed ----------

const CRITERIA = 'Trang https://pda.example.com/menu trả 200 và hiển thị "Thực đơn".\nPhiếu bếp in đủ món.';
const VERIFICATION = 'Nơi kiểm tra: máy chủ thật. Đã mở thử.\n1. Trang menu trả 200 và hiển thị Thực đơn: đạt.\n2. Phiếu bếp in đủ món: đạt.';
const SOLUTION = { solution: 'Thêm trang thực đơn cho bếp.', result: 'Đã chạy trên hệ thống thật.' };

async function setup(criteria = CRITERIA, over: Partial<Env> = {}) {
  const env = testEnv(over);
  await env.DB.prepare(
    `INSERT INTO project_ops (project_id, mcp_url, token_cipher, token_fingerprint, token_updated_at, updated_at, updated_by)
     VALUES ('pad-order', 'https://pda.example.com/mcp', 'x', 'abcd', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'test')`,
  ).run();
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, { ...FEATURE, acceptance_criteria: criteria }, { ownerDirect: true });
  await act(agent, made.id, 'start');
  return { env, agent, id: made.id };
}
const respond = (status: number, body: string, headers: Record<string, string> = {}) => new Response(body, { status, headers });
const stubFetch = (fn: (url: string) => Response | Promise<Response>) => {
  const spy = vi.fn(async (url: string) => fn(url));
  vi.stubGlobal('fetch', spy);
  return spy;
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('generate, run and score (database)', () => {
  it('resolves the project host from its console and its http verifiers only', async () => {
    const { env } = await setup();
    expect(await projectHosts(env.DB, 'pad-order')).toEqual(['pda.example.com']);
    await env.DB.prepare("INSERT INTO verifiers (partner_group, name, project_id, invocation, target, evidence_kinds, created_at, updated_at) VALUES (3, 'm', 'pad-order', 'http', 'https://probe.example.com/m', 'log', 'a', 'a')").run();
    await env.DB.prepare("INSERT INTO verifiers (partner_group, name, project_id, invocation, target, evidence_kinds, created_at, updated_at) VALUES (3, 'n', 'pad-order', 'mcp', 'tool.x', 'log', 'a', 'a')").run();
    expect(await projectHosts(env.DB, 'pad-order')).toEqual(['pda.example.com', 'probe.example.com']);
    expect(await projectHosts(env.DB, 'site-backup')).toEqual([]);
  });

  it('generates idempotently, supersedes checks the criteria no longer produce, and lists unchecked', async () => {
    const { env, agent, id } = await setup();
    const first = await generateChecks(agent, id);
    expect(first.checks).toHaveLength(1);
    expect(first.unchecked).toEqual([{ index: 1, criterion: 'Phiếu bếp in đủ món.', reason: 'no_check_found' }]);
    expect((await generateChecks(agent, id)).checks).toHaveLength(1);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM acceptance_checks').first<{ n: number }>())?.n).toBe(1);
    await env.DB.prepare('UPDATE requests SET acceptance_criteria = ? WHERE id = ?').bind('Trang https://pda.example.com/menu trả 404.', id).run();
    const next = await generateChecks(agent, id);
    expect(next.checks.map((c) => (c.spec as HttpProbeSpec).expect_status)).toEqual([404]);
    const all = await listChecks(agent, { request: id });
    expect(all.checks.map((c) => c.state).sort()).toEqual(['active', 'superseded']);
    const event = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'acceptance_checks_generated'").bind(id).first<{ n: number }>();
    expect(event?.n).toBe(3);
  });

  it('runs probes, records results and the mutation score, never passes a stored-not-run check', async () => {
    const { env, agent, id } = await setup(`${CRITERIA}\nMở https://pda.example.com/login, bấm \`#go\` và hiển thị "Xin chào".\nTrang https://pda.example.com/old không phải 404.`);
    const generated = await generateChecks(agent, id);
    expect(generated.checks.map((c) => c.kind)).toEqual(['http_probe', 'playwright', 'http_probe']);
    expect(generated.checks[1]?.script).toContain('page.locator("#go")');
    const spy = stubFetch((url) => (url.endsWith('/menu') ? respond(200, '<h1>Thực đơn</h1>') : respond(200, 'ok')));
    const report = await runChecks(agent, id, 'manual');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(report.summary).toEqual({ total: 3, pass: 2, fail: 0, error: 0, not_run: 1 });
    expect(report.results.map((r) => r.status)).toEqual(['pass', 'stored_not_run', 'pass']);
    // menu: 3 of 3 mutants caught; "not 404": 1 of 2 (a dead service would pass it)
    expect(report.mutation).toEqual({ total: 5, caught: 4, score: 0.8 });
    expect(report.results[2]?.survivors).toEqual(['degraded_response']);
    const stored = await listChecks(agent, { request: id });
    expect(stored.checks.map((c) => [c.last_status, c.mutation_score])).toEqual([['pass', 1], ['stored_not_run', null], ['pass', 0.5]]);
    const runs = await env.DB.prepare('SELECT COUNT(*) AS n FROM acceptance_check_runs WHERE request_id = ?').bind(id).first<{ n: number }>();
    expect(runs?.n).toBe(3);
  });

  it('reports a failing status, a missing body, a dead host and a timeout; follows redirects only on the host', async () => {
    const { agent, id } = await setup('Trang https://pda.example.com/menu trả 200 và hiển thị "Thực đơn".');
    await generateChecks(agent, id);
    stubFetch(() => respond(200, 'Lỗi'));
    expect((await runChecks(agent, id, 'manual')).results[0]).toMatchObject({ status: 'fail', http_status: 200, detail: 'body lacks "Thực đơn"' });
    stubFetch(() => respond(500, 'Thực đơn'));
    expect((await runChecks(agent, id, 'manual')).results[0]?.detail).toBe('status was 500, expected 200');
    stubFetch(() => { throw new TypeError('connect failed'); });
    expect((await runChecks(agent, id, 'manual')).results[0]).toMatchObject({ status: 'error', detail: 'no response: connect failed' });
    const hang = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    const slow = await runChecks(agent, id, 'manual', { fetchImpl: hang as unknown as typeof fetch, timeoutMs: 20 });
    expect(slow.results[0]).toMatchObject({ status: 'error', detail: 'no response: timeout after 20 ms' });
    const hops: string[] = [];
    stubFetch((url) => {
      hops.push(url);
      return url.endsWith('/menu') ? respond(302, '', { Location: '/menu/' }) : respond(200, 'Thực đơn');
    });
    expect((await runChecks(agent, id, 'manual')).results[0]?.status).toBe('pass');
    expect(hops).toEqual(['https://pda.example.com/menu', 'https://pda.example.com/menu/']);
    hops.length = 0;
    stubFetch((url) => { hops.push(url); return respond(302, '', { Location: 'https://evil.com/steal' }); });
    expect((await runChecks(agent, id, 'manual')).results[0]).toMatchObject({ status: 'fail', http_status: 302 });
    expect(hops).toEqual(['https://pda.example.com/menu']);
  });

  it('does not follow a redirect when the criterion expects one', async () => {
    const { agent, id } = await setup('Trang https://pda.example.com/old trả 301.');
    await generateChecks(agent, id);
    const spy = stubFetch(() => respond(301, '', { Location: '/new' }));
    expect((await runChecks(agent, id, 'manual')).results[0]?.status).toBe('pass');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('refuses to fetch a stored check whose host is no longer the project\'s', async () => {
    const { env, agent, id } = await setup('Trang https://pda.example.com/menu trả 200.');
    await generateChecks(agent, id);
    await env.DB.prepare("UPDATE project_ops SET mcp_url = 'https://other.example.org/mcp' WHERE project_id = 'pad-order'").run();
    const spy = stubFetch(() => respond(200, ''));
    const report = await runChecks(agent, id, 'manual');
    expect(spy).not.toHaveBeenCalled();
    expect(report.results[0]).toMatchObject({ status: 'error', detail: expect.stringContaining('foreign_host') });
  });
});

describe('deliver hook', () => {
  it('blocks a delivery with a failing probe, lists it, and leaves the request in progress', async () => {
    const { env, agent, id } = await setup();
    await generateChecks(agent, id);
    stubFetch(() => respond(500, 'boom'));
    const call = act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION });
    await expect(call).rejects.toMatchObject({ status: 409, code: 'ACCEPTANCE_CHECKS_FAILED', message: expect.stringContaining('https://pda.example.com/menu') });
    const row = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(id).first<{ status: string }>();
    expect(row?.status).toBe('in_progress');
    await expect(act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, skip_acceptance_checks: 'sai' })).rejects.toMatchObject({ code: 'ACCEPTANCE_CHECKS_FAILED' });
    await tick();
    expect((await listChecks(agent, { project: 'pad-order', regression: true })).checks).toHaveLength(0);
  });

  it('delivers past a failing probe only with a logged reason, and does not keep the failing check as regression', async () => {
    const { env, agent, id } = await setup();
    await generateChecks(agent, id);
    stubFetch(() => respond(500, 'boom'));
    const done = await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, skip_acceptance_checks: 'Trang menu đang bảo trì, đã hỏi chủ dự án.' });
    expect(done.status).toBe('accepted');
    await tick();
    const skipped = await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'acceptance_checks_skipped'").bind(id).first<{ detail: string }>();
    expect(skipped?.detail).toContain('Trang menu đang bảo trì');
    expect(skipped?.detail).toContain('https://pda.example.com/menu');
    expect((await listChecks(agent, { project: 'pad-order', regression: true })).checks).toHaveLength(0);
  });

  it('delivers on a pass, records the run, keeps the check as regression and seals it into the evidence', async () => {
    const { env, agent, id } = await setup();
    await generateChecks(agent, id);
    stubFetch(() => respond(200, 'Thực đơn'));
    const done = await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION });
    expect(done.status).toBe('accepted');
    await tick();
    const summary = await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'acceptance_checks'").bind(id).first<{ detail: string }>();
    expect(summary?.detail).toContain('1 đạt, 0 hỏng, 0 lỗi');
    expect(summary?.detail).toContain('1 tiêu chí chưa kiểm tự động được');
    const regression = (await listChecks(agent, { project: 'pad-order', regression: true })).checks;
    expect(regression).toHaveLength(1);
    expect(regression[0]).toMatchObject({ regression: true, last_status: 'pass', mutation_score: 1 });
    const evidence = await acceptanceEvidence(env.DB, id);
    expect(evidence).toMatchObject({ checks: [{ status: 'pass', regression: true }], mutation: { total: 3, caught: 3, score: 1 } });
    const { statement } = await deliveryStatement(agent, id);
    expect((statement.predicate as Record<string, unknown>).acceptance_checks).toMatchObject({ checks: [{ status: 'pass' }] });
  });

  it('delivers a request whose criteria yield no checks, listing them as unchecked and probing nothing', async () => {
    const { env, agent, id } = await setup('Phiếu bếp in đủ món.');
    const spy = stubFetch(() => respond(500, ''));
    expect((await act(agent, id, 'deliver', { ...SOLUTION, verification: 'Nơi kiểm tra: máy chủ thật.\n1. Phiếu bếp in đủ món: đạt.' })).status).toBe('accepted');
    expect(spy).not.toHaveBeenCalled();
    expect(await acceptanceEvidence(env.DB, id)).toBeNull();
    const event = await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'acceptance_checks'").bind(id).first<{ detail: string }>();
    expect(event?.detail).toContain('0 đạt, 0 hỏng, 0 lỗi');
    expect(event?.detail).toContain('1 tiêu chí chưa kiểm tự động được');
  });

  it('generates the checks at deliver when none are stored but the criteria yield some (and blocks on a failing one)', async () => {
    const { env, agent, id } = await setup();
    expect((await listChecks(agent, { request: id })).checks).toHaveLength(0);
    stubFetch(() => respond(500, 'boom'));
    await expect(act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION })).rejects.toMatchObject({ code: 'ACCEPTANCE_CHECKS_FAILED' });
    const stored = (await listChecks(agent, { request: id })).checks;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ kind: 'http_probe', last_status: 'fail', state: 'active' });
    // A repeat generates nothing new (idempotent) and a passing run delivers.
    stubFetch(() => respond(200, 'Thực đơn'));
    expect((await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION })).status).toBe('accepted');
    expect((await listChecks(agent, { request: id })).checks).toHaveLength(1);
    const runs = await env.DB.prepare('SELECT COUNT(*) AS n FROM acceptance_checks WHERE request_id = ?').bind(id).first<{ n: number }>();
    expect(runs?.n).toBe(1);
  });

  it('records no acceptance event for a deliver that fails on its tests format', async () => {
    const { env, agent, id } = await setup();
    await generateChecks(agent, id);
    stubFetch(() => respond(500, 'boom'));
    const bad = { ...SOLUTION, verification: VERIFICATION, tests: 'all green', skip_acceptance_checks: 'Trang menu đang bảo trì, đã hỏi chủ dự án.' };
    await expect(act(agent, id, 'deliver', bad)).rejects.toMatchObject({ status: 400 });
    const kinds = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind LIKE 'acceptance_checks%' AND kind <> 'acceptance_checks_generated'").bind(id).first<{ n: number }>();
    expect(kinds?.n).toBe(0);
    const row = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(id).first<{ status: string }>();
    expect(row?.status).toBe('in_progress');
  });

  it('records no acceptance event for a deliver that loses the race (CONFLICT)', async () => {
    const { env, agent, id } = await setup();
    await generateChecks(agent, id);
    // Another actor moves the request while the checks run, so the deliver's guarded update changes nothing.
    stubFetch(() => {
      (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(`UPDATE requests SET status = 'needs_info' WHERE id = ${id}`);
      return respond(500, 'boom');
    });
    const call = act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, skip_acceptance_checks: 'Trang menu đang bảo trì, đã hỏi chủ dự án.' });
    await expect(call).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind IN ('acceptance_checks', 'acceptance_checks_skipped')").bind(id).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it('writes the summary and skip events with the deliver, and the sealed bundle already shows the regression flag', async () => {
    const key = JSON.stringify(await crypto.subtle.exportKey('jwk', ((await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair).privateKey));
    const { env, agent, id } = await setup(CRITERIA, { EVIDENCE_SIGNING_KEY: key });
    stubFetch(() => respond(200, 'Thực đơn'));
    expect((await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION })).status).toBe('accepted');
    let bundle: { r2_key: string } | null = null;
    for (let i = 0; i < 50 && !bundle; i++) {
      await tick();
      bundle = await env.DB.prepare("SELECT r2_key FROM evidence_bundles WHERE kind = 'delivery' AND request_id = ?").bind(id).first<{ r2_key: string }>();
    }
    expect(bundle).not.toBeNull();
    const object = await env.FILES.get(bundle?.r2_key ?? '');
    const statement = decodePayload(JSON.parse(new TextDecoder().decode(await object!.arrayBuffer()))) as { predicate: { acceptance_checks: { checks: Array<{ regression: boolean }> } } };
    expect(statement.predicate.acceptance_checks.checks).toMatchObject([{ regression: true }]);
  });

  it('counts stored_not_run checks as neither pass nor failure', async () => {
    const { agent, id } = await setup('Mở https://pda.example.com/login, bấm `#go` và hiển thị "Xin chào".\nPhiếu bếp in đủ món.');
    await generateChecks(agent, id);
    const done = await act(agent, id, 'deliver', { ...SOLUTION, verification: 'Nơi kiểm tra: máy chủ thật. Đã thử.\n1. Mở trang đăng nhập, bấm nút và hiển thị Xin chào: đạt.\n2. Phiếu bếp in đủ món: đạt.' });
    expect(done.status).toBe('accepted');
    const evidence = await acceptanceEvidence(agent.env.DB, id);
    expect(evidence).toMatchObject({ checks: [{ kind: 'playwright', status: 'stored_not_run' }], mutation: { score: null } });
  });

  it('runs playwright checks through a UI runner on a manual run, on the registered demo with target demo', async () => {
    const { env, agent, id } = await setup('Mở https://pda.example.com/login, bấm `#go` và hiển thị "Xin chào".');
    await generateChecks(agent, id);
    const seen: Array<{ url: string; hosts: string[] }> = [];
    const ui = async (spec: { url: string }, hosts: string[]) => {
      seen.push({ url: spec.url, hosts });
      return { status: 'pass' as const, detail: '3 steps passed' };
    };
    expect((await runChecks(agent, id, 'manual', { ui })).results[0]).toMatchObject({ kind: 'playwright', status: 'pass', detail: '3 steps passed' });
    expect(seen[0]?.url).toBe('https://pda.example.com/login');
    await env.DB.prepare('DELETE FROM project_demos WHERE project_id = ?').bind('pad-order').run();
    expect((await runChecks(agent, id, 'manual', { ui, target: 'demo' })).results[0])
      .toMatchObject({ status: 'stored_not_run', detail: 'no enabled demo in the demo registry for this project' });
    await env.DB.prepare("INSERT INTO project_demos (project_id, spec, updated_by, updated_at) VALUES ('pad-order', ?, 't', 't')")
      .bind(JSON.stringify({ base_url: 'https://demo.example.com' })).run();
    const demo = await runChecks(agent, id, 'manual', { ui, target: 'demo' });
    expect(seen[1]).toEqual({ url: 'https://demo.example.com/login', hosts: ['pda.example.com', 'demo.example.com'] });
    expect(demo.results[0]?.detail).toBe('demo https://demo.example.com: 3 steps passed');
    const failing = async () => ({ status: 'fail' as const, detail: 'step 3: text "Xin chào" not shown' });
    expect((await runChecks(agent, id, 'manual', { ui: failing })).results[0]).toMatchObject({ status: 'fail', detail: 'step 3: text "Xin chào" not shown' });
    const wall = async () => ({ status: 'not_run' as const, detail: 'asks to sign in' });
    expect((await runChecks(agent, id, 'manual', { ui: wall })).results[0]?.status).toBe('stored_not_run');
    expect((await runChecks(agent, id, 'deliver')).results[0]?.status).toBe('stored_not_run');
  });

  it('lets the sweep keep a fresh browser result instead of opening the browser again', async () => {
    const { agent, id } = await setup('Mở https://pda.example.com/login, bấm `#go` và hiển thị "Xin chào".');
    await generateChecks(agent, id);
    let calls = 0;
    const failing = async () => { calls += 1; return { status: 'fail' as const, detail: 'step 3: text "Xin chào" not shown' }; };
    await runChecks(agent, id, 'manual', { ui: failing });
    const kept = await runChecks(agent, id, 'manual', { ui: failing, uiMinAgeMs: UI_SWEEP_RERUN_MS });
    expect(calls).toBe(1);
    expect(kept.results[0]).toMatchObject({ kind: 'playwright', status: 'fail' });
    expect(kept.results[0]?.detail).toMatch(/^browser result of .+ kept/);
    expect((await listChecks(agent, { request: id })).checks[0]).toMatchObject({ last_status: 'fail' });
    await runChecks(agent, id, 'manual', { ui: failing, uiMinAgeMs: 0 });
    expect(calls).toBe(2);
  });
});

describe('MCP tools', () => {
  const tool = (name: string) => ACCEPTANCE_TOOLS.find((t) => t.name === name) as (typeof ACCEPTANCE_TOOLS)[number];

  it('registers the three tools in the hub tool list', () => {
    for (const name of ['generate_acceptance_checks', 'list_acceptance_checks', 'run_acceptance_checks']) expect(TOOLS.some((t) => t.name === name), name).toBe(true);
  });

  it('serves owner and agent (a cloud pass is an agent) and refuses partners and viewers', async () => {
    const { env, id } = await setup();
    const code = `RT-${String(id).padStart(4, '0')}`;
    for (const actor of [OWNER, AGENT, { ...AGENT, id: 'agent:cloud', name: 'AI (cloud)' }]) {
      const ctx = ctxOf(env, actor);
      expect((await tool('generate_acceptance_checks').run(ctx, { id: code }) as { checks: unknown[] }).checks).toHaveLength(1);
      expect((await tool('list_acceptance_checks').run(ctx, { id: code }) as { checks: unknown[] }).checks).toHaveLength(1);
    }
    for (const actor of [PARTNER, VIEWER]) {
      const ctx = ctxOf(env, actor);
      for (const [name, args] of [['generate_acceptance_checks', { id: code }], ['list_acceptance_checks', { id: code }], ['run_acceptance_checks', { id: code }]] as const) {
        await expect(tool(name).run(ctx, args), name).rejects.toMatchObject({ status: 403 });
      }
    }
    stubFetch(() => respond(200, 'Thực đơn'));
    expect((await tool('run_acceptance_checks').run(ctxOf(env, OWNER), { id: code }) as { summary: { pass: number } }).summary.pass).toBe(1);
  });

  it('validates arguments', async () => {
    const { env } = await setup();
    const ctx = ctxOf(env, OWNER);
    await expect(tool('generate_acceptance_checks').run(ctx, { id: 'abc' })).rejects.toMatchObject({ status: 400 });
    await expect(tool('list_acceptance_checks').run(ctx, {})).rejects.toMatchObject({ status: 400 });
    await expect(tool('list_acceptance_checks').run(ctx, { id: 'RT-0001', project: 'pad-order' })).rejects.toMatchObject({ status: 400 });
    await expect(tool('list_acceptance_checks').run(ctx, { project: 'nope' })).rejects.toMatchObject({ status: 400 });
    await expect(tool('generate_acceptance_checks').run(ctx, { id: 'RT-9999' })).rejects.toMatchObject({ status: 404 });
    expect(await tool('list_acceptance_checks').run(ctx, { project: 'pad-order' })).toEqual({ project_id: 'pad-order', checks: [] });
  });
});
