import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { callInspectTool } from '../src/mcp/inspect';
import { createRequest } from '../src/services/requests';
import { act, confirmDelivery } from '../src/services/workflow';
import { AGENT, COVERS, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

type Raw = { exec: (sql: string) => void; prepare: (sql: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
type Block = { type: string; text?: string; data?: string; mimeType?: string };
const blocks = (result: unknown): Block[] => (result as { content: Block[] }).content;
const first = (result: unknown) => JSON.parse(blocks(result)[0].text!);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

async function inProgress(env: Env): Promise<number> {
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), created.id, 'approve', {});
  await act(ctxOf(env, AGENT), created.id, 'start', {});
  return created.id;
}

let seq = 0;
/** Stores a file in R2 and its attachment row; `commentInternal` attaches it to a new (internal or public) comment. */
async function attach(env: Env, requestId: number, name: string, type: string, bytes: Uint8Array, commentInternal?: boolean): Promise<string> {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  const key = `r/${requestId}/${id}`;
  await env.FILES.put(key, bytes.buffer.slice(0) as ArrayBuffer);
  let comment = 'NULL';
  if (commentInternal !== undefined) {
    raw(env).exec(`INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
      VALUES (${requestId}, 'AI', 'agent', 'ảnh', ${commentInternal ? 1 : 0}, 'mcp', 'comment', '2026-11-19T10:00:0${seq % 10}.000Z')`);
    comment = String((raw(env).prepare('SELECT MAX(id) AS id FROM comments').get() as { id: number }).id);
  }
  raw(env).exec(`INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
    VALUES ('${id}', ${requestId}, ${comment}, 0, '${name}', '${type}', ${bytes.byteLength}, '${key}', 'agent:imac', '2026-11-19T10:00:00.000Z')`);
  return id;
}

const reads = (env: Env) => raw(env).prepare('SELECT request_id, tool, attachment_id, actor FROM inspect_reads ORDER BY id').all();

describe('inspection console evidence tools (RT-0193)', () => {
  it('lists the request\'s public files, never internal-comment ones, and logs the read', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    const shot = await attach(env, id, 'man-hinh.png', 'image/png', PNG, false);
    await attach(env, id, 'noi-bo.png', 'image/png', PNG, true);
    const result = first(await callInspectTool(env, 'delivery_files', { id: String(id) }));
    expect(result.files.map((f: { attachment_id: string }) => f.attachment_id)).toEqual([shot]);
    expect(result.files[0]).toMatchObject({ filename: 'man-hinh.png', content_type: 'image/png', size: PNG.byteLength, uploaded_by: 'agent:imac' });
    expect(reads(env)).toEqual([{ request_id: id, tool: 'delivery_files', attachment_id: null, actor: 'inspect' }]);
  });

  it('returns a picture of its own request as an image block', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    const shot = await attach(env, id, 'man-hinh.png', 'image/png', PNG);
    const result = blocks(await callInspectTool(env, 'read_file', { id: String(id), attachment_id: shot }));
    expect(result[2]).toEqual({ type: 'image', mimeType: 'image/png', data: btoa(String.fromCharCode(...PNG)) });
    expect(result[1].text).toContain('no description: document conversion is not configured');
    expect(reads(env)).toEqual([{ request_id: id, tool: 'read_file', attachment_id: shot, actor: 'inspect' }]);
  });

  it('describes a picture in words and reads a PDF as text through Workers AI (RT-0439)', async () => {
    const seen: Array<{ name: string; type: string }> = [];
    const ai = {
      run: async () => ({}),
      toMarkdown: async (files: Array<{ name: string; blob: Blob }>) => files.map((f) => {
        seen.push({ name: f.name, type: f.blob.type });
        return f.blob.type === 'application/pdf'
          ? { name: f.name, format: 'markdown', data: '# Biên bản\nĐã duyệt. password=hunter2secret' }
          : { name: f.name, format: 'markdown', data: 'Nút "Hoàn tác (5 giây)" hiện ở góc dưới.' };
      }),
    };
    const env = testEnv({ AI: ai });
    const id = await inProgress(env);
    const shot = await attach(env, id, 'hoan-tac.png', 'image/png', PNG);
    const picture = blocks(await callInspectTool(env, 'read_file', { id: String(id), attachment_id: shot }));
    expect(picture[1].text).toContain('Hoàn tác (5 giây)');
    expect(picture[2].type).toBe('image');
    const pdf = await attach(env, id, 'bien-ban.pdf', 'application/pdf', new TextEncoder().encode('%PDF-1.4'));
    const read = blocks(await callInspectTool(env, 'read_file', { id: String(id), attachment_id: pdf }));
    expect(JSON.parse(read[0].text!)).toMatchObject({ filename: 'bien-ban.pdf', format: 'markdown from PDF', clipped: false });
    expect(read[1].text).toContain('Đã duyệt.');
    expect(read[1].text).not.toContain('hunter2secret');
    expect(seen).toEqual([{ name: 'hoan-tac.png', type: 'image/png' }, { name: 'bien-ban.pdf', type: 'application/pdf' }]);
  });

  it('a PDF that cannot be converted comes back as details with the reason', async () => {
    const env = testEnv({ AI: { run: async () => ({}), toMarkdown: async () => { throw new Error('conversion down'); } } });
    const id = await inProgress(env);
    const pdf = await attach(env, id, 'scan.pdf', 'application/octet-stream', new TextEncoder().encode('%PDF-1.4'));
    const result = blocks(await callInspectTool(env, 'read_file', { id: String(id), attachment_id: pdf }));
    expect(result).toHaveLength(1);
    expect(JSON.parse(result[0].text!).note).toContain('conversion down');
  });

  it('answers NOT_FOUND alike for another request\'s file, an internal-comment file and a missing one', async () => {
    const env = testEnv();
    const mine = await inProgress(env);
    const other = await inProgress(env);
    const foreign = await attach(env, other, 'khac.png', 'image/png', PNG);
    const internal = await attach(env, mine, 'noi-bo.png', 'image/png', PNG, true);
    const answers = await Promise.all([foreign, internal, 'nope'].map((attachment_id) => callInspectTool(env, 'read_file', { id: String(mine), attachment_id })));
    for (const [index, answer] of answers.entries()) {
      expect((answer as { isError?: boolean }).isError).toBe(true);
      expect(first(answer)).toEqual({ code: 'NOT_FOUND', message: `No file ${[foreign, internal, 'nope'][index]} on request ${mine}.` });
      expect(blocks(answer)).toHaveLength(1);
    }
    expect(reads(env)).toHaveLength(3);
  });

  it('returns text files with secrets masked', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    const log = await attach(env, id, 'kiem-thu.log', 'application/octet-stream', new TextEncoder().encode('ok 12 tests\napi_key=abcd1234secret\nBearer xyz.123'));
    const result = blocks(await callInspectTool(env, 'read_file', { id: String(id), attachment_id: log }));
    expect(result[1].text).toContain('ok 12 tests');
    expect(result[1].text).not.toContain('abcd1234secret');
    expect(result[1].text).not.toContain('xyz.123');
    const zip = await attach(env, id, 'bo-cai.zip', 'application/zip', PNG);
    const meta = blocks(await callInspectTool(env, 'read_file', { id: String(id), attachment_id: zip }));
    expect(meta).toHaveLength(1);
    expect(JSON.parse(meta[0].text!)).toMatchObject({ filename: 'bo-cai.zip', note: expect.stringContaining('details only') });
  });
});

describe('test report on delivery (RT-0193)', () => {
  const tests = { command: 'pnpm vitest run test/inspect.test.ts', passed: 41, failed: 1, skipped: 2, failures: [{ name: 'read_file', message: 'expected 1 got 2 token=sk-abcdefghijk' }], ran_at: '2026-11-19T10:00:00+07:00' };

  it('deliver stores the tests and test_results returns them with the verification', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    await act(ctxOf(env, AGENT), id, 'deliver', {
      solution: 'Thêm công cụ đọc bằng chứng.', result: 'Đã chạy trên máy nhóm làm.', partner_check: 'Xem lại trang yêu cầu giúp nhóm.', tests,
    });
    const result = first(await callInspectTool(env, 'test_results', { id: String(id) }));
    expect(result.tests).toMatchObject({ command: tests.command, passed: 41, failed: 1, skipped: 2, ran_at: tests.ran_at });
    expect(result.tests.failures[0].message).not.toContain('sk-abcdefghijk');
    expect(result.status).toBe('delivered');
    expect(reads(env)).toEqual([{ request_id: id, tool: 'test_results', attachment_id: null, actor: 'inspect' }]);
  });

  it('refuses a malformed report and keeps the old one when confirm_delivery has none', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    const base = { solution: 'Thêm công cụ đọc bằng chứng.', result: 'Đã chạy trên máy nhóm làm.', partner_check: 'Xem lại trang yêu cầu giúp nhóm.' };
    await expect(act(ctxOf(env, AGENT), id, 'deliver', { ...base, tests: { command: 'x', passed: -1, failed: 0 } })).rejects.toThrow(/passed/);
    await expect(act(ctxOf(env, AGENT), id, 'deliver', { ...base, tests: { passed: 1, failed: 0 } })).rejects.toThrow(/command/);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...base, tests });
    await confirmDelivery(ctxOf(env, AGENT), id, { verification: 'Nơi kiểm tra: https://rt.test/requests — đã thấy trang mở đúng.' + COVERS, partner_check: 'Xem lại trang yêu cầu giúp nhóm.' });
    expect(first(await callInspectTool(env, 'test_results', { id: String(id) })).tests.passed).toBe(41);
  });
});

describe('delivery checks (RT-0389)', () => {
  const enc = (text: string) => new TextEncoder().encode(text);
  const playwright = JSON.stringify({
    stats: { expected: 12, unexpected: 1, flaky: 1, skipped: 2, duration: 4321.5 },
    suites: [{ title: 'live.spec.ts', specs: [{ title: 'ok', ok: true, tests: [{ status: 'expected' }] }], suites: [
      { title: 'latency', specs: [{ title: 'two windows token=sk-abcdefghijk', ok: false, tests: [{ status: 'unexpected' }] }] },
    ] }],
  });

  it('summarises a Playwright report and typecheck / test logs and lists the missing evidence', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    await attach(env, id, 'playwright-report.json', 'application/json', enc(playwright));
    await attach(env, id, 'tsc.txt', 'text/plain', enc('$ tsc --noEmit\nsrc/a.ts(1,1): error TS2322: bad\nFound 1 error.'));
    await attach(env, id, 'vitest.log', 'application/octet-stream', enc('line\n Test Files  3 passed (3)\n      Tests  41 passed (41)'));
    await attach(env, id, 'other.json', 'application/json', enc('{"a":1}'));
    await attach(env, id, 'hidden-tsc.txt', 'text/plain', enc('error TS1'), true);
    const result = first(await callInspectTool(env, 'delivery_checks', { id: String(id) }));
    expect(result.playwright_reports).toHaveLength(1);
    expect(result.playwright_reports[0]).toMatchObject({ kind: 'playwright', passed: 12, failed: 1, flaky: 1, skipped: 2, duration_ms: 4322, verdict: 'fail' });
    expect(result.playwright_reports[0].failing).toEqual(['live.spec.ts > latency > two windows token=[redacted]'].map((t) => expect.stringContaining(t.slice(0, 30))));
    expect(JSON.stringify(result)).not.toContain('sk-abcdefghijk');
    const byName = Object.fromEntries(result.logs.map((l: { filename: string }) => [l.filename, l]));
    expect(byName['tsc.txt']).toMatchObject({ verdict: 'fail' });
    expect(byName['vitest.log']).toMatchObject({ verdict: 'pass' });
    expect(byName['hidden-tsc.txt']).toBeUndefined();
    expect(result.tests).toBeNull();
    expect(result.missing_evidence).toEqual(['test_report: the delivery carries no structured test report']);
    expect(reads(env)).toEqual([{ request_id: id, tool: 'delivery_checks', attachment_id: null, actor: 'inspect' }]);
  });

  it('says everything is missing when nothing is attached, and refuses an unknown request', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    const result = first(await callInspectTool(env, 'delivery_checks', { id: String(id) }));
    expect(result).toMatchObject({ playwright_reports: [], logs: [] });
    expect(result.missing_evidence).toHaveLength(4);
    expect((await callInspectTool(env, 'delivery_checks', { id: '99999' }) as { isError?: boolean }).isError).toBe(true);
  });
  it('lists a JSON file that is not a Playwright report as skipped and does not claim none is attached', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    await attach(env, id, 'cut.json', 'application/json', enc('{"stats":{"expected":1},"suites":['));
    const result = first(await callInspectTool(env, 'delivery_checks', { id: String(id) }));
    expect(result.skipped).toEqual([expect.objectContaining({ filename: 'cut.json', reason: 'not a Playwright JSON report (invalid JSON or no stats/suites)' })]);
    expect(result.missing_evidence.find((m: string) => m.startsWith('playwright'))).toContain('no readable');
  });

  it('reads at most three JSON files and lists the rest as skipped', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    for (let n = 0; n < 5; n += 1) await attach(env, id, `x${n}.json`, 'application/json', enc('{"a":1}'));
    const result = first(await callInspectTool(env, 'delivery_checks', { id: String(id) }));
    expect(result.skipped).toHaveLength(5);
    expect(result.skipped.filter((s: { reason: string }) => s.reason.startsWith('Not scanned'))).toHaveLength(2);
  });

  it('judges failure per match: "0 failed" passes, "0 errors, 1 failed" fails, a cross mark fails', async () => {
    const { summarizeLog } = await import('../src/mcp/inspectEvidence');
    expect(summarizeLog('Tests 5 passed, 0 failed')).toMatchObject({ verdict: 'pass' });
    expect(summarizeLog('0 errors, 1 failed')).toMatchObject({ verdict: 'fail' });
    expect(summarizeLog('✗ broken\n3 passed')).toMatchObject({ verdict: 'fail' });
  });
});
