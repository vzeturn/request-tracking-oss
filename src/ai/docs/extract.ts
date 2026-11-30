import { listZip, readZipEntry, type ZipEntry } from './zip';

/** Text pulled from one office file or web page, capped so one source cannot crowd out the others. */
export const MAX_SOURCE_CHARS = 60_000;
const MAX_ROWS = 400;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code.startsWith('#x')) return String.fromCodePoint(parseInt(code.slice(2), 16));
    if (code.startsWith('#')) return String.fromCodePoint(parseInt(code.slice(1), 10));
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

const strip = (xml: string): string => decodeXml(xml.replace(/<[^>]+>/g, ''));
const utf8 = (bytes: Uint8Array): string => new TextDecoder('utf-8').decode(bytes);

async function entryText(bytes: Uint8Array, entries: ZipEntry[], name: string): Promise<string | null> {
  const entry = entries.find((e) => e.name === name);
  return entry ? utf8(await readZipEntry(bytes, entry)) : null;
}

export async function docxText(bytes: Uint8Array): Promise<string> {
  const entries = listZip(bytes);
  const xml = await entryText(bytes, entries, 'word/document.xml');
  if (xml === null) throw new Error('word/document.xml missing');
  const withBreaks = xml.replace(/<w:tab\/>/g, '\t').replace(/<w:br\/>/g, '\n').replace(/<\/w:p>/g, '\n').replace(/<\/w:tc>/g, '\t');
  return strip(withBreaks).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function cellText(attrs: string, inner: string, shared: string[]): string {
  const type = /\bt="([^"]*)"/.exec(attrs)?.[1] ?? '';
  const value = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
  if (type === 's') return shared[Number(value)] ?? '';
  if (type === 'inlineStr') return strip(/<is>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? '');
  return value === undefined ? '' : decodeXml(value);
}

export async function xlsxText(bytes: Uint8Array): Promise<string> {
  const entries = listZip(bytes);
  const sharedXml = await entryText(bytes, entries, 'xl/sharedStrings.xml');
  const shared = sharedXml ? [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => strip(m[1]!)) : [];
  const workbook = (await entryText(bytes, entries, 'xl/workbook.xml')) ?? '';
  const names = [...workbook.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => decodeXml(m[1]!));
  const sheets = entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a.name)![1]) - Number(/(\d+)\.xml$/.exec(b.name)![1]));
  const out: string[] = [];
  for (const [index, sheet] of sheets.entries()) {
    const xml = utf8(await readZipEntry(bytes, sheet));
    out.push(`## Trang tính: ${names[index] ?? `Sheet${index + 1}`}`);
    let rows = 0;
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (++rows > MAX_ROWS) { out.push('… (còn nhiều dòng nữa, đã cắt bớt)'); break; }
      const cells = [...row[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => cellText(c[1]!, c[2] ?? '', shared));
      if (cells.some((c) => c.trim())) out.push(cells.join('\t').trimEnd());
    }
  }
  return out.join('\n');
}

export async function pptxText(bytes: Uint8Array): Promise<string> {
  const entries = listZip(bytes);
  const slides = entries.filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a.name)![1]) - Number(/(\d+)\.xml$/.exec(b.name)![1]));
  const out: string[] = [];
  for (const [index, slide] of slides.entries()) {
    const xml = utf8(await readZipEntry(bytes, slide));
    const text = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXml(m[1]!)).join('\n');
    out.push(`## Slide ${index + 1}\n${text}`);
  }
  return out.join('\n\n');
}

/** A web page as plain text: scripts and styles dropped, block tags become line breaks. */
export function htmlText(html: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const body = html
    .replace(/<(script|style|noscript|svg|template|title|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|br)\s*>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeXml(body).replace(/[ \t\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return `${title ? `${decodeXml(title.trim())}\n\n` : ''}${text}`;
}

export const clipText = (text: string): string =>
  text.length > MAX_SOURCE_CHARS ? `${text.slice(0, MAX_SOURCE_CHARS)}\n… (đã cắt bớt phần còn lại)` : text;

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
