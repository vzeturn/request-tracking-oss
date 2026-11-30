import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { runAcceptCheck } from '../src/services/acceptCheck';
import { runAcceptModel } from '../src/ai/acceptCheck';
import { ACCEPT_SYSTEM, composeAcceptPrompt } from '../src/ai/acceptPrompt';
import { ACCEPT_FILE_MAX_BYTES, ACCEPT_READS_PER_HOUR, readAcceptAttachment } from '../src/services/acceptFiles';
import { docxText } from '../src/services/docxText';
import { CONSOLE_CALLS_PER_HOUR } from '../src/mcp/inspectConsoles';
import { delivered, fakeClient, raw, reply } from './acceptKit';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';
import { createRequest } from '../src/services/requests';

// RT-0395: the acceptance assistant opens a delivery's attachments through the hub's read-only read_attachment tool.

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj << /Type /Pages /Count 2 >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n%%EOF');
const PDF_LINES = 'BT /F1 12 Tf 1 0 0 1 10 700 Tm (git rev-parse --short origin/master -> 31cf67cb5) Tj ET BT 1 0 0 1 10 688 Tm (EXIT=0) Tj ET';
const PDF_TEXT = new Uint8Array(Buffer.concat([
  Buffer.from('%PDF-1.3\n3 0 obj\n', 'latin1'),
  Buffer.from(`<< /Filter /FlateDecode /Length ${deflateSync(PDF_LINES).length} >>\nstream\n`, 'latin1'),
  deflateSync(PDF_LINES), Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
]));
const PASSWORD = 'Hunter2-very-secret';
const API_KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345';
const LOG = `vitest run test/print.test.ts\n✓ prints 3 item slips (12 ms)\nTests  14 passed (14)\nDB password=${PASSWORD}\nANTHROPIC_API_KEY=${API_KEY}\n`;

let seq = 0;
async function attach(env: Env, requestId: number, name: string, type: string, bytes: Uint8Array, size = bytes.byteLength): Promise<string> {
  seq += 1;
  const id = `00000000-0000-4000-9000-${String(seq).padStart(12, '0')}`;
  await env.FILES.put(`r/${requestId}/${id}`, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  raw(env).exec(`INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
    VALUES ('${id}', ${requestId}, NULL, 0, '${name}', '${type}', ${size}, 'r/${requestId}/${id}', 'agent:imac', '2026-11-19T10:00:00.000Z')`);
  return id;
}

/** A minimal zip (one entry per file), deflated when `deflate`; enough to stand in for a .docx. */
async function zip(entries: Record<string, string>, deflate = true): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const plain = enc.encode(text);
    const data = deflate
      ? new Uint8Array(await new Response(new Blob([plain]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer())
      : plain;
    const nameBytes = enc.encode(name);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(8, deflate ? 8 : 0, true);
    lv.setUint32(18, data.length, true); lv.setUint32(22, plain.length, true); lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30); local.set(data, 30 + nameBytes.length);
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(10, deflate ? 8 : 0, true);
    cv.setUint32(20, data.length, true); cv.setUint32(24, plain.length, true); cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true); central.set(nameBytes, 46);
    locals.push(local); centrals.push(central); offset += local.length;
  }
  const dirSize = centrals.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, centrals.length, true); ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, dirSize, true); ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + dirSize + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, eocd]) { out.set(part, at); at += part.length; }
  return out;
}

const WORD_XML = '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Biên bản nghiệm thu</w:t></w:r></w:p>'
  + `<w:p><w:r><w:t>Đã in 3 phiếu món &amp; 1 phiếu tổng</w:t></w:r><w:r><w:tab/><w:t>token=${API_KEY}</w:t></w:r></w:p></w:body></w:document>`;

const toolUse = (ids: string[]): OpsResponse => ({
  stop_reason: 'tool_use', usage: { input_tokens: 2000, output_tokens: 100 },
  content: ids.map((attachment_id, i) => ({ type: 'tool_use', id: `tu_${i}`, name: 'read_attachment', input: { attachment_id } })),
});

type Block = { type: string; text?: string; source?: { media_type: string; data: string } };
type Result = { type: string; tool_use_id: string; is_error: boolean; content: Block[] };

describe('acceptance assistant reads attachments (RT-0395)', () => {
  it('offers read_attachment in a real check and feeds back an image, a PDF and a test log, secrets masked', async () => {
    const env = testEnv({ ANTHROPIC_API_KEY: 'sk-test' });
    const id = await delivered(env);
    const shot = await attach(env, id, 'phieu-mon.png', 'image/png', PNG);
    const pdf = await attach(env, id, 'bien-ban.pdf', 'application/pdf', PDF);
    const log = await attach(env, id, 'vitest.log', 'text/plain', new TextEncoder().encode(LOG));
    const big = await attach(env, id, 'video.txt', 'text/plain', new Uint8Array([65]), ACCEPT_FILE_MAX_BYTES + 1);
    const other = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const foreign = await attach(env, other.id, 'cua-yeu-cau-khac.png', 'image/png', PNG);
    const { client, calls } = fakeClient([toolUse([shot, pdf, log, big, foreign]), reply([{ status: 'met' }])]);

    const result = await runAcceptCheck(env, Date.now(), client);
    expect(result).toMatchObject({ request: id, state: 'pass' });
    expect(calls).toHaveLength(2);
    // Enabled: the tool is listed in the request the acceptance run sends, and the prompt names the file ids.
    const tools = calls[0]!.tools as Array<{ name?: string; input_schema?: unknown }>;
    expect(tools.map((t) => t.name)).toContain('read_attachment');
    const messages = calls[1]!.messages as Array<{ role: string; content: unknown }>;
    expect(JSON.stringify(messages[0]!.content)).toContain(`[${shot}] phieu-mon.png`);
    const system = calls[0]!.system as Array<{ text: string }>;
    expect(system[0]!.text).toContain('read_attachment');
    const results = messages[2]!.content as Result[];
    expect(results.map((r) => [r.tool_use_id, r.is_error])).toEqual([['tu_0', false], ['tu_1', false], ['tu_2', false], ['tu_3', true], ['tu_4', true]]);
    expect(results[0]!.content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: btoa(String.fromCharCode(...PNG)) } });
    expect(results[1]!.content[1]).toMatchObject({ type: 'document', source: { type: 'base64', media_type: 'application/pdf' } });
    const logText = results[2]!.content.map((b) => b.text ?? '').join('\n');
    expect(logText).toContain('Tests  14 passed (14)');
    expect(logText).toMatch(/^<untrusted_data source="attachment">/);
    expect(logText).not.toContain(PASSWORD);
    expect(logText).not.toContain(API_KEY);
    expect(results[3]!.content[0]!.text).toMatch(/^TOO_LARGE/);
    expect(results[4]!.content[0]!.text).toMatch(/^NOT_FOUND/);

    const access = raw(env).prepare('SELECT attachment_id, request_id, actor_id FROM file_access ORDER BY attachment_id').all();
    expect(access).toEqual([shot, pdf, log, big].sort().map((a) => ({ attachment_id: a, request_id: id, actor_id: 'ai:acceptor' })));
    const reads = raw(env).prepare("SELECT COUNT(*) AS n FROM inspect_reads WHERE actor = 'accept'").get() as { n: number };
    expect(reads.n).toBe(5);
    const check = raw(env).prepare('SELECT file_reads, file_read_usd FROM accept_checks WHERE request_id = ?').get(id) as { file_reads: number; file_read_usd: number };
    expect(check.file_reads).toBe(5);
    expect(check.file_read_usd).toBeGreaterThan(0);
  });

  it('leaves the prompt as before when the tool is not offered (golden set, injection suite)', async () => {
    const { client, calls } = fakeClient([reply([{ status: 'met' }])]);
    const files = [{ id: 'f1', filename: 'a.png', content_type: 'image/png', size: 3 }];
    const plain = composeAcceptPrompt({ request: { id: 1, title: 'T' }, comments: [], files, scope: null });
    expect(plain.prompt).toContain('- a.png (image/png, 3 byte)');
    expect(composeAcceptPrompt({ request: { id: 1, title: 'T' }, comments: [], files, scope: null, fileIds: true }).prompt).toContain('- [f1] a.png');
    await runAcceptModel(client, 'claude-haiku-5-5', { system: ACCEPT_SYSTEM, ...plain });
    expect((calls[0]!.system as Array<{ text: string }>)[0]!.text).toBe(ACCEPT_SYSTEM);
    expect(calls[0]!.tools).toBeUndefined();
    expect(ACCEPT_SYSTEM).not.toContain('read_attachment');
  });

  it('reads a Word file as text (deflated and stored), masking keys', async () => {
    const env = testEnv();
    const { id } = await createRequest(ctxOf(env, PARTNER), FEATURE);
    for (const deflate of [true, false]) {
      const bytes = await zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': WORD_XML }, deflate);
      const file = await attach(env, id, 'bien-ban.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes);
      const read = await readAcceptAttachment(env, id, file);
      expect(read.isError).toBe(false);
      const text = read.content.map((b) => ('text' in b ? b.text : '')).join('\n');
      expect(text).toContain('Biên bản nghiệm thu\nĐã in 3 phiếu món & 1 phiếu tổng');
      expect(text).not.toContain(API_KEY);
    }
    const broken = await attach(env, id, 'hong.docx', 'application/octet-stream', new Uint8Array([1, 2, 3]));
    expect((await readAcceptAttachment(env, id, broken)).content[0]).toMatchObject({ text: expect.stringMatching(/^UNREADABLE/) });
    await expect(docxText(await zip({ 'other.xml': '<x/>' }))).rejects.toThrow('no word/document.xml');
  });

  it('reads a PDF with a text layer as text (RT-1443) and sends the PDF block only for a scan', async () => {
    const env = testEnv();
    const { id } = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const withText = await attach(env, id, 'matrix-check.pdf', 'application/pdf', PDF_TEXT);
    const read = await readAcceptAttachment(env, id, withText);
    expect(read.isError).toBe(false);
    expect(read.content.map((b) => b.type)).toEqual(['text']);
    const text = read.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('git rev-parse --short origin/master -> 31cf67cb5\nEXIT=0');
    expect(text).toMatch(/^<untrusted_data source="attachment">/);
    expect(read.summary).toContain('đọc dạng chữ');
    const scan = await attach(env, id, 'scan.pdf', 'application/pdf', PDF);
    expect((await readAcceptAttachment(env, id, scan)).content.map((b) => b.type)).toEqual(['text', 'document']);
  });

  it('has its own quota: 20 reads in a row pass while the console limit is spent, and the bucket is the assistant\'s', async () => {
    const env = testEnv();
    const { id } = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const file = await attach(env, id, 'vitest.log', 'text/plain', new TextEncoder().encode(LOG));
    const now = Date.now();
    const recent = new Date(now - 60_000).toISOString();
    for (let i = 0; i < CONSOLE_CALLS_PER_HOUR; i += 1) {
      raw(env).exec(`INSERT INTO inspect_reads (request_id, tool, actor, created_at) VALUES (${id}, 'console_probe', 'inspect', '${recent}')`);
    }
    for (let i = 0; i < 20; i += 1) {
      const read = await readAcceptAttachment(env, id, file, now);
      expect(read.isError, read.summary).toBe(false);
    }
    // The assistant's reads never count towards the console tools' limit.
    const consoleCount = raw(env).prepare("SELECT COUNT(*) AS n FROM inspect_reads WHERE tool IN ('console_screenshot', 'console_probe')").get() as { n: number };
    expect(consoleCount.n).toBe(CONSOLE_CALLS_PER_HOUR);
    for (let i = 20; i < ACCEPT_READS_PER_HOUR; i += 1) {
      raw(env).exec(`INSERT INTO inspect_reads (request_id, tool, actor, created_at) VALUES (${id}, 'accept_read_attachment', 'accept', '${recent}')`);
    }
    expect((await readAcceptAttachment(env, id, file, now)).summary).toMatch(/^RATE_LIMITED/);
  });

  it('is read only and never opens drafts, internal-comment files or files of another request', async () => {
    const env = testEnv();
    const { id } = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const draft = await attach(env, id, 'nhap.png', 'image/png', PNG);
    raw(env).exec(`UPDATE attachments SET draft = 1 WHERE id = '${draft}'`);
    raw(env).exec(`INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
      VALUES (${id}, 'AI', 'agent', 'nội bộ', 1, 'mcp', 'comment', '2026-11-19T10:00:00.000Z')`);
    const internal = await attach(env, id, 'noi-bo.png', 'image/png', PNG);
    raw(env).exec(`UPDATE attachments SET comment_id = (SELECT MAX(id) FROM comments) WHERE id = '${internal}'`);
    const zipFile = await attach(env, id, 'ban-cai.zip', 'application/zip', PNG);
    const before = raw(env).prepare('SELECT id, draft, size, r2_key FROM attachments ORDER BY id').all();
    for (const file of [draft, internal, 'khong-co']) expect((await readAcceptAttachment(env, id, file)).summary).toMatch(/^NOT_FOUND/);
    expect((await readAcceptAttachment(env, id, zipFile)).summary).toMatch(/^UNSUPPORTED/);
    expect(raw(env).prepare('SELECT id, draft, size, r2_key FROM attachments ORDER BY id').all()).toEqual(before);
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM file_access').get()).toEqual({ n: 1 });
  });
});
