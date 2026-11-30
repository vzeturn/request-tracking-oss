/**
 * Plain text of a PDF without a dependency (RT-1443): the acceptance assistant's read_attachment sends this text instead of
 * a PDF block, because a gateway key (Kiro proxy) may not read PDF blocks inside a tool result. Best effort and bounded:
 * it scans the file's `N G obj` bodies, inflates FlateDecode streams (platform DecompressionStream, zlib format) and
 * reads the text operators (Tj, TJ, ', ") of page content with each font's ToUnicode map (bfchar/bfrange) or Latin-1.
 * Object streams, encryption and scans give no text: the caller then falls back to the PDF block.
 */

export const PDF_TEXT_MAX_CHARS = 60_000;
const MAX_STREAM_BYTES = 4_000_000;
const MAX_STREAMS = 400;

interface PdfObject { dict: string; stream: Uint8Array | null }

/** One char per byte. TextDecoder('latin1') is windows-1252 (0x80..0x9F change), which would corrupt string bytes. */
function latin(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

async function inflate(data: Uint8Array): Promise<Uint8Array | null> {
  try {
    const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.byteLength;
      if (total >= MAX_STREAM_BYTES) { await reader.cancel(); break; }
    }
    const out = new Uint8Array(Math.min(total, MAX_STREAM_BYTES));
    let offset = 0;
    for (const part of parts) {
      const take = Math.min(part.byteLength, out.length - offset);
      out.set(part.subarray(0, take), offset);
      offset += take;
    }
    return out;
  } catch {
    // A corrupt or truncated stream only loses that stream's text.
    return null;
  }
}

/** The file's indirect objects (number -> dictionary text and raw stream bytes), found by scanning. */
function scanObjects(bytes: Uint8Array): Map<number, PdfObject> {
  const text = latin(bytes);
  const objects = new Map<number, PdfObject>();
  const head = /(\d+)\s+\d+\s+obj\b/g;
  for (let m = head.exec(text); m; m = head.exec(text)) {
    const bodyStart = m.index + m[0].length;
    const end = text.indexOf('endobj', bodyStart);
    const body = text.slice(bodyStart, end < 0 ? text.length : end);
    const marker = body.indexOf('stream');
    if (marker < 0) { objects.set(Number(m[1]), { dict: body, stream: null }); continue; }
    let from = bodyStart + marker + 'stream'.length;
    if (text[from] === '\r') from += 1;
    if (text[from] === '\n') from += 1;
    const to = text.indexOf('endstream', from);
    let stop = to < 0 ? (end < 0 ? text.length : end) : to;
    // The end-of-line before endstream is not part of the data; trailing bytes make the inflater fail.
    if (stop > from && text[stop - 1] === '\n') stop -= 1;
    if (stop > from && text[stop - 1] === '\r') stop -= 1;
    const raw = bytes.subarray(from, stop);
    objects.set(Number(m[1]), { dict: body.slice(0, marker), stream: raw });
    head.lastIndex = Math.max(head.lastIndex, end < 0 ? text.length : end);
  }
  return objects;
}

const decodedStream = async (object: PdfObject | undefined): Promise<string | null> => {
  if (!object?.stream) return null;
  if (!/\/FlateDecode/.test(object.dict)) return /\/Filter/.test(object.dict) ? null : latin(object.stream);
  const data = await inflate(object.stream);
  return data ? latin(data) : null;
};

type CMap = Map<number, string>;
const hexUnits = (hex: string): string => {
  const clean = hex.replace(/\s+/g, '');
  let out = '';
  for (let i = 0; i + 4 <= clean.length; i += 4) out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
  if (clean.length < 4 && clean.length >= 2) out = String.fromCharCode(parseInt(clean, 16));
  return out;
};

/** Code -> text pairs of a ToUnicode CMap and the width in bytes of its codes. */
function parseCMap(text: string): { map: CMap; width: number } {
  const map: CMap = new Map();
  const space = /begincodespacerange\s*<([0-9a-fA-F]+)>/.exec(text);
  const width = space ? Math.max(1, Math.ceil(space[1]!.length / 2)) : 1;
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) map.set(parseInt(pair[1]!, 16), hexUnits(pair[2]!.padStart(4, '0')));
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const range of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]*)\])/g)) {
      const lo = parseInt(range[1]!, 16);
      const hi = Math.min(parseInt(range[2]!, 16), lo + 0xffff);
      if (range[3] !== undefined) {
        const base = parseInt(range[3], 16);
        for (let code = lo; code <= hi; code += 1) map.set(code, String.fromCodePoint(base + code - lo));
      } else {
        const targets = [...(range[4] ?? '').matchAll(/<([0-9a-fA-F]+)>/g)].map((t) => hexUnits(t[1]!.padStart(4, '0')));
        for (let code = lo; code <= hi && code - lo < targets.length; code += 1) map.set(code, targets[code - lo]!);
      }
    }
  }
  return { map, width };
}

interface FontMap { map: CMap; width: number }

/** Resource font name (/TT1) -> its ToUnicode map, across every font object of the file. */
async function fontMaps(objects: Map<number, PdfObject>): Promise<Map<string, FontMap>> {
  const byObject = new Map<number, FontMap>();
  for (const [num, object] of objects) {
    const ref = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(object.dict);
    if (!ref) continue;
    const cmap = await decodedStream(objects.get(Number(ref[1])));
    if (cmap) byObject.set(num, parseCMap(cmap));
  }
  const byName = new Map<string, FontMap>();
  for (const object of objects.values()) {
    const fonts = /\/Font\s*<<([^>]*)>>/.exec(object.dict);
    if (!fonts) continue;
    for (const entry of fonts[1]!.matchAll(/\/([^\s/]+)\s+(\d+)\s+\d+\s+R/g)) {
      const found = byObject.get(Number(entry[2]));
      if (found && !byName.has(entry[1]!)) byName.set(entry[1]!, found);
    }
  }
  return byName;
}

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

type Token = { kind: 'str'; bytes: number[] } | { kind: 'num'; value: number } | { kind: 'name'; value: string } | { kind: 'op'; value: string } | { kind: 'open' } | { kind: 'close' };

function* tokens(src: string): Generator<Token> {
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i += 1; continue; }
    if (c === '%') { while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1; continue; }
    if (c === '(') {
      const bytes: number[] = [];
      let depth = 1;
      i += 1;
      while (i < src.length && depth > 0) {
        const d = src[i]!;
        if (d === '\\') {
          const next = src[i + 1] ?? '';
          const octal = /^[0-7]{1,3}/.exec(src.slice(i + 1, i + 4));
          if (octal) { bytes.push(parseInt(octal[0], 8) & 0xff); i += 1 + octal[0].length; continue; }
          if (next === '\n') { i += 2; continue; }
          if (next === '\r') { i += src[i + 2] === '\n' ? 3 : 2; continue; }
          bytes.push((ESCAPES[next] ?? next).charCodeAt(0) & 0xff);
          i += 2;
          continue;
        }
        if (d === '(') depth += 1;
        if (d === ')') { depth -= 1; if (depth === 0) break; }
        bytes.push(d.charCodeAt(0) & 0xff);
        i += 1;
      }
      i += 1;
      yield { kind: 'str', bytes };
      continue;
    }
    if (c === '<' && src[i + 1] !== '<') {
      const close = src.indexOf('>', i);
      const hex = src.slice(i + 1, close < 0 ? src.length : close).replace(/\s+/g, '');
      const bytes: number[] = [];
      for (let k = 0; k < hex.length; k += 2) bytes.push(parseInt(hex.slice(k, k + 2).padEnd(2, '0'), 16) & 0xff);
      i = close < 0 ? src.length : close + 1;
      yield { kind: 'str', bytes };
      continue;
    }
    if (c === '[') { yield { kind: 'open' }; i += 1; continue; }
    if (c === ']') { yield { kind: 'close' }; i += 1; continue; }
    if (c === '<' || c === '>') { i += 2; continue; }
    if (c === '/') {
      let j = i + 1;
      while (j < src.length && !/[\s/[\]()<>]/.test(src[j]!)) j += 1;
      yield { kind: 'name', value: src.slice(i + 1, j) };
      i = j;
      continue;
    }
    let j = i;
    while (j < src.length && !/[\s/[\]()<>]/.test(src[j]!)) j += 1;
    if (j === i) { i += 1; continue; }
    const word = src.slice(i, j);
    i = j;
    yield /^[+-]?(\d+\.?\d*|\.\d+)$/.test(word) ? { kind: 'num', value: Number(word) } : { kind: 'op', value: word };
  }
}

/** Code points 0x80..0xFF of the MacRomanEncoding (Quartz PDFs); the Apple logo at 0xF0 reads as nothing. */
const MAC_ROMAN_HIGH = 'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»… ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\u0000ÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ';

function showText(bytes: number[], font: FontMap | undefined, macRoman: boolean): string {
  if (!font) return bytes.map((b) => (macRoman && b >= 0x80 ? (MAC_ROMAN_HIGH[b - 0x80] ?? '') : String.fromCharCode(b))).join('').replace(/\u0000/g, '');
  let out = '';
  for (let k = 0; k < bytes.length; k += font.width) {
    let code = 0;
    for (let b = 0; b < font.width; b += 1) code = (code << 8) | (bytes[k + b] ?? 0);
    out += font.map.get(code) ?? (font.width === 1 ? String.fromCharCode(code) : '');
  }
  return out;
}

/** Text of one page content stream, one line per text line. */
function contentText(src: string, fonts: Map<string, FontMap>, macRoman: boolean): string {
  let out = '';
  let font: FontMap | undefined;
  let lastY: number | null = null;
  let stack: Token[] = [];
  let array: Array<number | number[]> | null = null;
  const newline = (): void => { if (out && !out.endsWith('\n')) out += '\n'; };
  for (const token of tokens(src)) {
    if (token.kind === 'open') { array = []; continue; }
    if (token.kind === 'close') {
      if (array) {
        for (const piece of array) out += typeof piece === 'number' ? (piece < -200 ? ' ' : '') : showText(piece, font, macRoman);
        array = null;
      }
      continue;
    }
    if (array) {
      if (token.kind === 'str') array.push(token.bytes);
      else if (token.kind === 'num') array.push(token.value);
      continue;
    }
    if (token.kind !== 'op') { stack.push(token); if (stack.length > 8) stack.shift(); continue; }
    const nums = stack.filter((t): t is { kind: 'num'; value: number } => t.kind === 'num').map((t) => t.value);
    const last = stack[stack.length - 1];
    switch (token.value) {
      case 'Tf': font = fonts.get(String((stack.find((t) => t.kind === 'name') as { value?: string } | undefined)?.value ?? '')); break;
      case 'Tj': case "'": case '"':
        if (token.value !== 'Tj') newline();
        if (last?.kind === 'str') out += showText(last.bytes, font, macRoman);
        break;
      case 'Tm': { const y = nums[5]; if (y !== undefined) { if (lastY !== null && y !== lastY) newline(); lastY = y; } break; }
      case 'Td': case 'TD': if ((nums[1] ?? 0) !== 0) newline(); break;
      case 'T*': case 'ET': newline(); break;
      case 'BT': break;
      default: break;
    }
    stack = [];
  }
  return out;
}

/** The text of a PDF, trimmed and capped at `maxChars`; empty when it has no readable text layer or is not a PDF. */
export async function pdfText(bytes: Uint8Array, maxChars = PDF_TEXT_MAX_CHARS): Promise<string> {
  if (latin(bytes.subarray(0, 1024)).indexOf('%PDF-') < 0) return '';
  const objects = scanObjects(bytes);
  const fonts = await fontMaps(objects);
  const macRoman = latin(bytes).includes('/MacRomanEncoding');
  const pages: string[] = [];
  let total = 0;
  let streams = 0;
  for (const object of objects.values()) {
    if (!object.stream || /\/Type\s*\/(?:XObject|ObjStm|XRef|Metadata|FontFile)|\/Length[123]|\/ICCBased|\/N\s+\d|begincmap/.test(object.dict)) continue;
    streams += 1;
    if (streams > MAX_STREAMS || total >= maxChars) break;
    const src = await decodedStream(object);
    if (!src || !/\bBT\b/.test(src)) continue;
    const text = contentText(src, fonts, macRoman).replace(/[ \t]+\n/g, '\n').trim();
    if (!text) continue;
    pages.push(text);
    total += text.length + 2;
  }
  return pages.join('\n\n').slice(0, maxChars).trim();
}
