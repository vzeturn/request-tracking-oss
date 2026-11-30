/**
 * Plain text of a Word (.docx) file without a dependency (RT-0395, ADR 0089): a .docx is a zip archive whose body is
 * `word/document.xml`. This reads the zip's central directory, inflates that one entry with the platform's
 * DecompressionStream ('deflate-raw', Workers and Node 22) and keeps the text runs, one line per paragraph.
 * Bounded: the inflated XML stops at MAX_XML_BYTES, so a zip bomb costs at most that much memory.
 */

const MAX_XML_BYTES = 4_000_000;
const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const BODY = 'word/document.xml';

export class DocxError extends Error {}

/** The entry's compressed bytes and method, found through the central directory (sizes there are always right). */
function findEntry(bytes: Uint8Array, name: string): { method: number; data: Uint8Array } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end-of-central-directory record sits in the last 22 + 65535 (comment) bytes.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i -= 1) {
    if (view.getUint32(i, true) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new DocxError('not a zip archive');
  const entries = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let n = 0; n < entries; n += 1) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== CENTRAL_SIG) throw new DocxError('broken zip directory');
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const entryName = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    if (entryName === name) {
      if (local + 30 > bytes.length || view.getUint32(local, true) !== LOCAL_SIG) throw new DocxError('broken zip entry');
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      if (start + compressed > bytes.length) throw new DocxError('truncated zip entry');
      return { method, data: bytes.subarray(start, start + compressed) };
    }
    at += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
    if (total >= MAX_XML_BYTES) { await reader.cancel(); break; }
  }
  const out = new Uint8Array(Math.min(total, MAX_XML_BYTES));
  let offset = 0;
  for (const part of parts) {
    const take = Math.min(part.byteLength, out.length - offset);
    out.set(part.subarray(0, take), offset);
    offset += take;
    if (offset >= out.length) break;
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Text of WordprocessingML: paragraphs and breaks become new lines, tabs tabs, every other tag goes. */
export function wordXmlText(xml: string): string {
  return xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:(?:br|cr)\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
      if (code[0] === '#') {
        const point = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : all;
      }
      return ENTITIES[code.toLowerCase()] ?? all;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The text of a .docx; DocxError when the file is not a readable Word document. */
export async function docxText(bytes: Uint8Array): Promise<string> {
  const entry = findEntry(bytes, BODY);
  if (!entry) throw new DocxError(`no ${BODY} in the archive`);
  let xml: Uint8Array;
  if (entry.method === 0) xml = entry.data.subarray(0, MAX_XML_BYTES);
  else if (entry.method === 8) xml = await inflate(entry.data);
  else throw new DocxError(`unsupported zip compression method ${entry.method}`);
  return wordXmlText(new TextDecoder().decode(xml));
}
