import { describe, expect, it } from 'vitest';
import { compileForbidden, compileRules, excluder, exportFile, globToRegex, mitLicense, readMap, rewrite, scan } from '../scripts/publicExportCore.mjs';

const map = readMap(`// private
{ "license_holder": "Sample Co", "exclude": ["ops/**"],
  "replace": [["[a-z.]+@brandx[.]test", "", "someone@example.com"], ["ShopCo", "", "SampleCo"], { "stem": "brandx", "to": "sample" }],
  "forbidden": ["brandx", "shopco"] }`);
const options = { rules: map.rules, forbidden: map.forbidden, excluded: excluder(['secret/**', '*.pem', ...map.exclude]) };

describe('public export (RT-1541)', () => {
  it('matches globs: ** crosses directories, * stays in one segment, dots are literal', () => {
    expect(globToRegex('docs/**').test('docs/a/b.md')).toBe(true);
    expect(globToRegex('*.png').test('a/b.png')).toBe(false);
    expect(globToRegex('**/*.png').test('a/b.png')).toBe(true);
    expect(globToRegex('a.b').test('axb')).toBe(false);
  });

  it('rewrites a stem in its lower, capitalised and upper forms, and explicit rules in order', () => {
    const rules = compileRules([['Brand-X', '', 'Sample'], { stem: 'brandx', to: 'sample' }]);
    expect(rewrite('brandx Brandx BRANDX_KEY Brand-X brandx-api', rules)).toBe('sample Sample SAMPLE_KEY Sample sample-api');
    expect(() => compileRules([{ stem: 'x' }])).toThrow('replace rule');
  });

  it('reports what is left of a forbidden name, whatever its case', () => {
    expect(scan('a BrandX b brandx', compileForbidden(['brandx']))).toEqual([{ pattern: 'brandx', count: 2, sample: 'BrandX' }]);
    expect(scan('clean', compileForbidden(['brandx']))).toEqual([]);
  });

  it('leaves excluded paths out, also when only the rewritten path is excluded', () => {
    expect(exportFile('secret/key.txt', Buffer.from('x'), options)).toBeNull();
    expect(exportFile('ops/run.md', Buffer.from('x'), options)).toBeNull();
    expect(exportFile('a/tls.pem', Buffer.from('x'), options)).not.toBeNull(); // *.pem is one segment
  });

  it('rewrites the path and the text of a file and finds nothing forbidden afterwards', () => {
    const file = exportFile('docs/brandx-setup.md', Buffer.from('Ask an.b@brandx.test at ShopCo about BRANDX_TOKEN.'), options)!;
    expect(file.path).toBe('docs/sample-setup.md');
    expect(file.data.toString()).toBe('Ask someone@example.com at SampleCo about SAMPLE_TOKEN.');
    expect(file.hits).toEqual([]);
  });

  it('flags a name no rule rewrites, and copies binary files untouched', () => {
    const text = exportFile('a.md', Buffer.from('made by shopco'), options)!;
    expect(text.hits).toEqual([{ pattern: 'shopco', count: 1, sample: 'shopco' }]);
    const bytes = Buffer.from([0x89, 0x50, 0x00, 0x62, 0x72, 0x61, 0x6e, 0x64, 0x78]);
    const image = exportFile('img/brandx.png', bytes, options)!;
    expect(image).toMatchObject({ path: 'img/sample.png', binary: true, hits: [] });
    expect(image.data.equals(bytes)).toBe(true);
  });

  it('reads the licence holder from the map and writes an MIT text for it', () => {
    expect(map.licenseHolder).toBe('Sample Co');
    expect(mitLicense('Sample Co', 2026)).toContain('Copyright (c) 2026 Sample Co');
    expect(() => readMap('[1]')).toThrow('JSON object');
  });
});
