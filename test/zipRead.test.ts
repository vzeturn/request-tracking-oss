import { randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ZIP_LIMITS, isTextName, isZip, readZip, unsafeZipPath } from '../src/services/zipRead';

/** RT-0580: the zip reader of chat Drive files. Archives are built here byte by byte; no binary fixture is stored. */

interface Entry { name: string; data?: Uint8Array | string; method?: number; flags?: number; declared?: number; compressed?: Uint8Array }

function zip(entries: Entry[]): Uint8Array {
  const enc = new TextEncoder();
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === 'string' ? enc.encode(e.data) : e.data ?? new Uint8Array();
    const method = e.method ?? 8;
    const body = e.compressed ?? (method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw);
    const name = enc.encode(e.name);
    const size = e.declared ?? raw.byteLength;
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, e.flags ?? 0, true);
    head.setUint16(8, method, true); head.setUint32(18, body.byteLength, true); head.setUint32(22, size, true);
    head.setUint16(26, name.byteLength, true);
    local.push(new Uint8Array(head.buffer), name, body);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true); dir.setUint16(4, 20, true); dir.setUint16(6, 20, true); dir.setUint16(8, e.flags ?? 0, true);
    dir.setUint16(10, method, true); dir.setUint32(20, body.byteLength, true); dir.setUint32(24, size, true);
    dir.setUint16(28, name.byteLength, true); dir.setUint32(42, offset, true);
    central.push(new Uint8Array(dir.buffer), name);
    offset += 30 + name.byteLength + body.byteLength;
  }
  const dirSize = central.reduce((n, c) => n + c.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, dirSize, true); end.setUint32(16, offset, true);
  const parts = [...local, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

describe('zip reader', () => {
  it('reads deflated and stored text entries, lists binaries and nested archives by name only', async () => {
    const bytes = zip([
      { name: 'docs/readme.md', data: '# Máy in\nKhông ra bill.' },
      { name: 'log.txt', data: 'line 1\nline 2', method: 0 },
      { name: 'docs/', data: '', method: 0 },
      { name: 'shot.png', data: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) },
      { name: 'inner.zip', data: 'PK fake' },
    ]);
    expect(isZip(bytes)).toBe(true);
    const out = await readZip(bytes);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.entries.map((e) => [e.path, e.read, e.reason ?? ''])).toEqual([
      ['docs/readme.md', true, ''], ['log.txt', true, ''], ['shot.png', false, 'binary'], ['inner.zip', false, 'nested_archive'],
    ]);
    expect(out.entries[0]!.text).toBe('# Máy in\nKhông ra bill.');
    expect(out.entries[1]!.text).toBe('line 1\nline 2');
    expect(out.entries[2]!.text).toBeUndefined();
    expect(out.inflatedBytes).toBe(new TextEncoder().encode('# Máy in\nKhông ra bill.line 1\nline 2').byteLength);
  });

  it('refuses a zip bomb by ratio before inflating anything', async () => {
    const out = await readZip(zip([{ name: 'zeros.txt', data: new Uint8Array(5 * 1024 * 1024) }]));
    expect(out).toMatchObject({ ok: false, code: 'zip_bomb' });
    if (!out.ok) expect(out.inflatedBytes).toBe(0);
  });

  it('refuses an archive whose declared total is over the limit', async () => {
    const big = new Uint8Array(randomBytes(1024 * 1024));
    const entries = Array.from({ length: 21 }, (_, i) => ({ name: `f${i}.bin`, data: big }));
    expect(await readZip(zip(entries))).toMatchObject({ ok: false, code: 'zip_too_large' });
  });

  it('stops inflating an entry that lies about its size and never goes past the declared bytes', async () => {
    const real = new Uint8Array(3 * 1024 * 1024).fill(65);
    const compressed = new Uint8Array(deflateRawSync(real));
    // Declared as small as its compressed body, so the ratio check passes; the inflater must stop at the declared size.
    const out = await readZip(zip([{ name: 'lie.txt', data: real, compressed, declared: compressed.byteLength }]));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.entries[0]).toMatchObject({ path: 'lie.txt', read: false, reason: 'size_mismatch' });
    expect(out.inflatedBytes).toBeLessThanOrEqual(compressed.byteLength + 64 * 1024);
  });

  it('refuses more than 50 entries', async () => {
    const entries = Array.from({ length: ZIP_LIMITS.maxEntries + 1 }, (_, i) => ({ name: `f${i}.txt`, data: 'x' }));
    expect(await readZip(zip(entries))).toMatchObject({ ok: false, code: 'zip_too_many_entries' });
    expect((await readZip(zip(entries.slice(0, ZIP_LIMITS.maxEntries)))).ok).toBe(true);
  });

  it.each(['../etc/passwd', '/abs.txt', 'a/../../b.txt', 'win\\evil.txt', 'C:evil.txt', 'c:/x.txt', 'nul\u0000.txt'])(
    'refuses the unsafe entry name %j', async (name) => {
      expect(unsafeZipPath(name)).toBe(true);
      expect(await readZip(zip([{ name: 'ok.txt', data: 'x' }, { name, data: 'x' }]))).toMatchObject({ ok: false, code: 'zip_unsafe_path' });
    },
  );

  it('skips encrypted entries and unknown methods, refuses zip64 and garbage', async () => {
    const enc = await readZip(zip([{ name: 'secret.txt', data: 'x', flags: 1 }, { name: 'odd.txt', data: 'x', method: 12, compressed: new Uint8Array([1]) }]));
    expect(enc.ok).toBe(true);
    if (enc.ok) expect(enc.entries.map((e) => e.reason)).toEqual(['encrypted', 'unsupported_method']);
    const zip64 = zip([{ name: 'a.txt', data: 'x' }]);
    new DataView(zip64.buffer).setUint32(zip64.byteLength - 6, 0xffffffff, true);
    expect(await readZip(zip64)).toMatchObject({ ok: false, code: 'zip64' });
    expect(await readZip(new TextEncoder().encode('not a zip at all'))).toMatchObject({ ok: false, code: 'zip_corrupt' });
    const bad = zip([{ name: 'a.txt', data: 'hello', compressed: new Uint8Array([0xff, 0xff, 0xff, 0xff]), declared: 5 }]);
    const broken = await readZip(bad);
    expect(broken.ok && broken.entries[0]).toMatchObject({ read: false, reason: 'corrupt' });
  });

  it('knows which names are text', () => {
    for (const name of ['a.txt', 'b.MD', 'c.csv', 'd.json', 'e.xml', 'f.html', 'g.yaml', 'h.yml', 'i.log', 'j.ts', 'k.py', 'l.sql', 'm.cs', 'n.go']) {
      expect(isTextName(name)).toBe(true);
    }
    for (const name of ['a.png', 'b.pdf', 'c.zip', 'd.exe', 'README']) expect(isTextName(name)).toBe(false);
  });
});
