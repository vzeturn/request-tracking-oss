/**
 * A small, defensive zip reader for files the chat opens from Google Drive (RT-0580, ADR 0094). No dependency: it
 * reads the central directory itself and inflates with the platform's `DecompressionStream('deflate-raw')` (Workers and
 * Node both have it). Everything in the archive is untrusted: sizes and names are checked before any byte is inflated,
 * and the inflater is stopped as soon as an entry produces more than it declared or than the limits allow.
 */

export const ZIP_LIMITS = {
  maxEntries: 50,
  /** Declared and actually inflated bytes over the whole archive. */
  maxTotalBytes: 20 * 1024 * 1024,
  /** Declared uncompressed / compressed size of one entry. */
  maxRatio: 100,
  /** Bytes inflated from one text entry; the text is clipped further before it reaches the model. */
  maxTextBytesPerEntry: 256 * 1024,
} as const;

/** Extensions read as text; anything else is listed by name only. */
export const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'html', 'htm', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'log', 'sql', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'cs', 'go', 'java', 'kt', 'swift', 'rb', 'php', 'rs', 'c', 'h',
  'cpp', 'hpp', 'sh', 'ps1', 'bat', 'css', 'scss', 'vue', 'svelte', 'dart', 'env', 'properties', 'gradle', 'tf', 'csproj',
  'sln', 'slnx', 'config', 'resx', 'razor', 'cshtml',
]);
const ARCHIVE_EXTENSIONS = new Set(['zip', 'jar', 'war', 'apk', 'ipa', 'docx', 'xlsx', 'pptx', '7z', 'rar', 'gz', 'tgz', 'bz2', 'xz', 'tar']);

const extensionOf = (name: string): string => {
  const base = name.split('/').pop() ?? '';
  return base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
};
export const isTextName = (name: string): boolean => TEXT_EXTENSIONS.has(extensionOf(name));

/** True for names that could escape a folder or confuse a tool: absolute, `..`, backslash, drive letter, NUL. */
export function unsafeZipPath(name: string): boolean {
  if (!name || name.includes('\u0000') || name.includes('\\')) return true;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return true;
  return name.split('/').some((part) => part === '..');
}

export const isZip = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;

export type ZipSkip = 'binary' | 'nested_archive' | 'encrypted' | 'unsupported_method' | 'size_mismatch' | 'corrupt' | 'over_total';
export interface ZipEntry { path: string; size: number; read: boolean; text?: string; truncated?: boolean; reason?: ZipSkip }
export type ZipRefusal = 'zip_corrupt' | 'zip64' | 'zip_too_many_entries' | 'zip_unsafe_path' | 'zip_too_large' | 'zip_bomb';
export type ZipOutcome =
  | { ok: true; entries: ZipEntry[]; inflatedBytes: number }
  | { ok: false; code: ZipRefusal; inflatedBytes: number };

interface DirEntry { name: string; flags: number; method: number; compressed: number; size: number; offset: number }

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** The central directory, or why it cannot be trusted. Nothing is inflated here. */
function directory(bytes: Uint8Array): DirEntry[] | ZipRefusal {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 0xffff); i -= 1) {
    if (view.getUint32(i, true) === EOCD) { end = i; break; }
  }
  if (end < 0) return 'zip_corrupt';
  const count = view.getUint16(end + 10, true);
  const dirSize = view.getUint32(end + 12, true);
  const dirOffset = view.getUint32(end + 16, true);
  if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) return 'zip64';
  if (count > ZIP_LIMITS.maxEntries) return 'zip_too_many_entries';
  if (dirOffset + dirSize > end) return 'zip_corrupt';
  const decoder = new TextDecoder('utf-8');
  const entries: DirEntry[] = [];
  let at = dirOffset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > end || view.getUint32(at, true) !== CENTRAL) return 'zip_corrupt';
    const nameLength = view.getUint16(at + 28, true);
    const skip = nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (at + 46 + skip > end) return 'zip_corrupt';
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const offset = view.getUint32(at + 42, true);
    if (compressed === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) return 'zip64';
    entries.push({
      name: decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)), flags: view.getUint16(at + 8, true),
      method: view.getUint16(at + 10, true), compressed, size, offset,
    });
    at += 46 + skip;
  }
  return entries;
}

/** The checks on the whole archive, all on declared values, before a single byte is inflated. */
function refusal(entries: DirEntry[]): ZipRefusal | null {
  if (entries.some((e) => unsafeZipPath(e.name))) return 'zip_unsafe_path';
  if (entries.reduce((n, e) => n + e.size, 0) > ZIP_LIMITS.maxTotalBytes) return 'zip_too_large';
  if (entries.some((e) => e.size > 0 && (e.compressed === 0 ? e.method !== 0 : e.size / e.compressed > ZIP_LIMITS.maxRatio))) return 'zip_bomb';
  return null;
}

/** The compressed body of an entry, located through its local header. */
function body(bytes: Uint8Array, entry: DirEntry): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (entry.offset + 30 > bytes.byteLength || view.getUint32(entry.offset, true) !== LOCAL) return null;
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
  if (start + entry.compressed > bytes.byteLength) return null;
  return bytes.subarray(start, start + entry.compressed);
}

/**
 * Inflates raw deflate data, reading at most `cap + 1` bytes: the caller learns whether more would have come without
 * the platform ever producing it all. `received` counts every byte the inflater handed over.
 */
async function inflate(data: Uint8Array, cap: number): Promise<{ bytes: Uint8Array; over: boolean; received: number } | null> {
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  // A write fails when the reader below stops early or the data is corrupt; the reader reports the real outcome.
  const fed = writer.write(data as Uint8Array<ArrayBuffer>).then(() => writer.close()).catch(() => undefined);
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let over = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > cap) {
        chunks.push(value.subarray(0, value.byteLength - (received - cap)));
        over = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  } catch {
    await fed;
    return null;
  }
  await fed;
  const out = new Uint8Array(Math.min(received, cap));
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return { bytes: out, over, received };
}

/**
 * Reads an archive: text entries come back decoded (at most `maxTextBytesPerEntry` each), other entries by name and size
 * only. A refusal (`ok: false`) means nothing of the archive is trusted.
 */
export async function readZip(bytes: Uint8Array): Promise<ZipOutcome> {
  const dir = directory(bytes);
  if (typeof dir === 'string') return { ok: false, code: dir, inflatedBytes: 0 };
  const refused = refusal(dir);
  if (refused) return { ok: false, code: refused, inflatedBytes: 0 };
  const decoder = new TextDecoder('utf-8');
  const entries: ZipEntry[] = [];
  let inflated = 0;
  for (const e of dir) {
    if (e.name.endsWith('/')) continue;
    const base = { path: e.name, size: e.size };
    const skip = (reason: ZipSkip): void => { entries.push({ ...base, read: false, reason }); };
    if (ARCHIVE_EXTENSIONS.has(extensionOf(e.name))) { skip('nested_archive'); continue; }
    if (!isTextName(e.name)) { skip('binary'); continue; }
    if ((e.flags & 1) === 1) { skip('encrypted'); continue; }
    if (e.method !== 0 && e.method !== 8) { skip('unsupported_method'); continue; }
    const data = body(bytes, e);
    if (!data) { skip('corrupt'); continue; }
    const room = ZIP_LIMITS.maxTotalBytes - inflated;
    const cap = Math.min(e.size, ZIP_LIMITS.maxTextBytesPerEntry, room);
    if (cap < Math.min(e.size, ZIP_LIMITS.maxTextBytesPerEntry)) { skip('over_total'); continue; }
    let out: { bytes: Uint8Array; over: boolean; received: number } | null;
    if (e.method === 0) {
      if (data.byteLength !== e.size) { skip('size_mismatch'); continue; }
      out = { bytes: data.subarray(0, cap), over: data.byteLength > cap, received: Math.min(data.byteLength, cap) };
    } else {
      out = await inflate(data, cap);
    }
    if (!out) { skip('corrupt'); continue; }
    inflated += out.received;
    // More output than the entry declared: the directory lied, so the entry is not trusted.
    if (out.over && cap === e.size) { skip('size_mismatch'); continue; }
    if (!out.over && out.bytes.byteLength !== e.size) { skip('size_mismatch'); continue; }
    entries.push({ ...base, read: true, text: decoder.decode(out.bytes), ...(out.over ? { truncated: true } : {}) });
  }
  return { ok: true, entries, inflatedBytes: inflated };
}
