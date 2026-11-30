import { describe, expect, it } from 'vitest';
import { docxText, htmlText, pptxText, xlsxText } from '../src/ai/docs/extract';
import { checkLink, fetchLink } from '../src/ai/docs/link';
import type { Splitter } from '../src/ai/splitter';
import { usageOf } from '../src/ai/usage';
import { analyzeSources } from '../src/services/split';
import { OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

/** A stored (uncompressed) ZIP: enough for the reader, which does not check checksums. */
function zip(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = enc.encode(name);
    const data = enc.encode(text);
    const local = new Uint8Array(30 + n.length);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true); dv.setUint32(18, data.length, true); dv.setUint32(22, data.length, true); dv.setUint16(26, n.length, true);
    local.set(n, 30);
    const entry = new Uint8Array(46 + n.length);
    const cv = new DataView(entry.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, n.length, true); cv.setUint32(42, offset, true);
    entry.set(n, 46);
    chunks.push(local, data); central.push(entry);
    offset += local.length + data.length;
  }
  const size = central.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, central.length, true); ev.setUint16(10, central.length, true);
  ev.setUint32(12, size, true); ev.setUint32(16, offset, true);
  const all = [...chunks, ...central, end];
  const out = new Uint8Array(all.reduce((s, c) => s + c.length, 0));
  let at = 0;
  for (const part of all) { out.set(part, at); at += part.length; }
  return out;
}

const file = (name: string, content: string | Uint8Array): File => new File([content as BlobPart], name);

const EMPTY = {
  project_id: '', type: null, title: '', priority: 'normal', severity: null, desired_date: '', description: '',
  business_reason: '', current_behavior: '', expected_behavior: '', steps_to_reproduce: '', acceptance_criteria: '',
  location: '', environment: '', affected_scope: '',
} as const;

function splitter(requests: Array<Record<string, unknown>>) {
  const seen: Array<{ kinds: string[]; note: string }> = [];
  const run: Splitter = async (_projects, sources, note) => {
    seen.push({ kinds: sources.map((s) => `${s.kind}:${s.name}`), note });
    return {
      output: { summary: 'Tách xong.', notes: '', requests: requests.map((r) => ({ ...EMPTY, ...r })) as never },
      model: 'fake', usage: usageOf('claude-sonnet-5-5', { input_tokens: 1000, output_tokens: 300 }),
    };
  };
  return { run, seen };
}

describe('document text extraction', () => {
  it('reads paragraphs, tabs and entities from a .docx', async () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>Lỗi in phiếu &amp; bếp</w:t></w:r></w:p><w:p><w:r><w:t>Cần sửa</w:t></w:r><w:tab/><w:r><w:t>gấp</w:t></w:r></w:p></w:body></w:document>';
    expect(await docxText(zip({ 'word/document.xml': xml }))).toBe('Lỗi in phiếu & bếp\nCần sửa\tgấp');
  });

  it('reads shared strings, numbers and sheet names from a .xlsx', async () => {
    const files = {
      'xl/workbook.xml': '<workbook><sheets><sheet name="Góp ý" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>Việc</t></si><si><t>Mức</t></si><si><t>Sửa báo cáo</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>3</v></c></row></sheetData></worksheet>',
    };
    const text = await xlsxText(zip(files));
    expect(text).toContain('## Trang tính: Góp ý');
    expect(text).toContain('Việc\tMức');
    expect(text).toContain('Sửa báo cáo\t3');
  });

  it('reads slide text from a .pptx and drops scripts from a web page', async () => {
    expect(await pptxText(zip({ 'ppt/slides/slide1.xml': '<p:sld><a:t>Thêm nút in</a:t></p:sld>' }))).toContain('Thêm nút in');
    expect(htmlText('<html><title>Góp ý</title><script>evil()</script><p>Một</p><p>Hai</p></html>')).toBe('Góp ý\n\nMột\nHai');
  });
});

describe('links', () => {
  it('accepts only public https addresses', () => {
    expect(checkLink('https://example.com/a').hostname).toBe('example.com');
    for (const bad of ['http://example.com', 'https://localhost/x', 'https://10.0.0.1/x', 'https://intranet/x', 'https://a.internal/x', 'https://u:p@example.com', 'ftp://example.com', 'khong phai link']) {
      expect(() => checkLink(bad), bad).toThrow();
    }
  });

  it('follows a redirect but refuses one that leads inside', async () => {
    const page = new Response('<p>Xin chào</p>', { headers: { 'Content-Type': 'text/html' } });
    const hop = async (url: RequestInfo | URL) => String(url).includes('/old')
      ? new Response(null, { status: 302, headers: { Location: '/new' } }) : page.clone();
    expect((await fetchLink('https://example.com/old', hop as typeof fetch)).text).toContain('Xin chào');
    const inside = async () => new Response(null, { status: 302, headers: { Location: 'https://127.0.0.1/admin' } });
    await expect(fetchLink('https://example.com/old', inside as typeof fetch)).rejects.toThrow();
  });
});

describe('analyzeSources', () => {
  it('splits sources into drafts, marks which are ready and drops a project id it invented', async () => {
    const env = testEnv();
    const project = await env.DB.prepare('SELECT id FROM projects WHERE active = 1 LIMIT 1').first<{ id: string }>();
    const { run, seen } = splitter([
      { project_id: project!.id, type: 'feature', title: 'In phiếu riêng cho từng món', description: 'Bếp cần phiếu riêng cho từng món sau phiếu tổng để xào nấu đúng thứ tự.' },
      { project_id: 'khong-co', type: 'bug', title: 'Lỗi' },
    ]);
    const form = new FormData();
    form.append('files', file('gop-y.docx', zip({ 'word/document.xml': '<w:p><w:t>Nội dung</w:t></w:p>' })));
    form.append('files', file('cu.doc', 'x'));
    form.append('note', 'Gửi từ cuộc họp');
    const out = await analyzeSources(ctxOf(env, PARTNER), form, run);
    expect(out.items).toHaveLength(2);
    expect(out.items[0]!.ready).toBe(true);
    expect(out.items[1]!.draft.project_id).toBe('');
    expect(out.items[1]!.ready).toBe(false);
    expect(out.skipped[0]!.name).toBe('cu.doc');
    expect(seen[0]).toEqual({ kinds: ['text:gop-y.docx'], note: 'Gửi từ cuộc họp' });
    const turns = await env.DB.prepare('SELECT COUNT(*) AS n FROM intake_turns').first<{ n: number }>();
    expect(turns!.n).toBe(1);
  });

  it('refuses when nothing can be read, when nothing is sent, and for viewers', async () => {
    const env = testEnv();
    const { run } = splitter([]);
    const bad = new FormData();
    bad.append('files', file('cu.xls', 'x'));
    await expect(analyzeSources(ctxOf(env, OWNER), bad, run)).rejects.toMatchObject({ status: 400 });
    await expect(analyzeSources(ctxOf(env, OWNER), new FormData(), run)).rejects.toMatchObject({ status: 400 });
    await expect(analyzeSources(ctxOf(env, VIEWER), new FormData(), run)).rejects.toMatchObject({ status: 403 });
    await expect(analyzeSources(ctxOf(env, OWNER), new FormData(), null)).rejects.toMatchObject({ status: 503 });
  });
});
