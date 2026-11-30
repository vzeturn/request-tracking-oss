import { describe, expect, it } from 'vitest';
import { docxText, htmlText, pptxText, xlsxText } from '../src/ai/docs/extract';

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
