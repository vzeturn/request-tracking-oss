import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { pdfText } from '../src/services/pdfText';

// RT-1443: the acceptance assistant gets the text of a PDF attachment from the hub (a gateway key may not read PDF blocks).

const enc = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'latin1'));

function pdf(objects: Record<number, { dict: string; stream?: string | Uint8Array }>): Uint8Array {
  const parts: Buffer[] = [Buffer.from('%PDF-1.3\n', 'latin1')];
  for (const [num, { dict, stream }] of Object.entries(objects)) {
    parts.push(Buffer.from(`${num} 0 obj\n`, 'latin1'));
    if (stream === undefined) parts.push(Buffer.from(`${dict}\n`, 'latin1'));
    else {
      const body = deflateSync(typeof stream === 'string' ? Buffer.from(stream, 'latin1') : Buffer.from(stream));
      parts.push(Buffer.from(dict.replace(/>>\s*$/, `/Filter /FlateDecode /Length ${body.length} >>`) + '\nstream\n', 'latin1'), body, Buffer.from('\nendstream\n', 'latin1'));
    }
    parts.push(Buffer.from('endobj\n', 'latin1'));
  }
  parts.push(Buffer.from('%%EOF', 'latin1'));
  return new Uint8Array(Buffer.concat(parts));
}

const PAGE = { dict: '<< /Type /Page /Parent 2 0 R /Resources << /Font << /TT1 6 0 R /TT2 7 0 R >> >> /Contents 3 0 R >>' };
const CMAP = '1 begincodespacerange\n<00><FF>\nendcodespacerange\n1 beginbfchar\n<21> <0041>\nendbfchar\n1 beginbfrange\n<22><23><0042>\nendbfrange\n';

describe('pdfText', () => {
  it('reads literal strings line by line and joins TJ pieces', async () => {
    const content = 'q BT /TT1 12 Tf 1 0 0 1 10 700 Tm (git rev-parse --short) Tj ET Q BT 1 0 0 1 10 688 Tm [(EXIT) -20 (=0)] TJ ET BT 1 0 0 1 10 676 Tm (a \\(b\\) \\101) Tj ET';
    const text = await pdfText(pdf({ 3: { dict: '<< >>', stream: content }, 1: PAGE, 6: { dict: '<< /Type /Font /Subtype /TrueType >>' } }));
    expect(text).toBe('git rev-parse --short\nEXIT=0\na (b) A');
  });

  it('maps codes through the font ToUnicode map (bfchar, bfrange) and hex strings', async () => {
    const content = 'BT /TT2 10 Tf 1 0 0 1 0 700 Tm <212223> Tj ET';
    const text = await pdfText(pdf({
      3: { dict: '<< >>', stream: content }, 1: PAGE,
      7: { dict: '<< /Type /Font /Subtype /TrueType /ToUnicode 14 0 R >>' }, 14: { dict: '<< >>', stream: CMAP },
    }));
    expect(text).toBe('ABC');
  });

  it('decodes MacRoman and keeps 0x80..0x9F bytes intact', async () => {
    const content = 'BT /TT1 12 Tf 1 0 0 1 10 700 Tm (Ch\\207n \\216) Tj ET';
    const text = await pdfText(pdf({ 3: { dict: '<< >>', stream: content }, 1: PAGE, 6: { dict: '<< /Type /Font /Subtype /TrueType /Encoding /MacRomanEncoding >>' } }));
    expect(text).toBe('Chán é');
  });

  it('returns an empty string for a PDF without a text layer or a broken file', async () => {
    expect(await pdfText(enc('%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF'))).toBe('');
    expect(await pdfText(enc('not a pdf at all'))).toBe('');
    expect(await pdfText(pdf({ 3: { dict: '<< >>', stream: 'q 10 10 100 100 re f Q' } }))).toBe('');
  });

  it('stops at the size cap', async () => {
    const line = 'BT 1 0 0 1 0 700 Tm (' + 'x'.repeat(1000) + ') Tj ET\n';
    const text = await pdfText(pdf({ 3: { dict: '<< >>', stream: line.repeat(200) } }), 5_000);
    expect(text.length).toBeLessThanOrEqual(5_000);
    expect(text.length).toBeGreaterThan(4_000);
  });
});
