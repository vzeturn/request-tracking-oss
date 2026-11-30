import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module without types
import { PLACEHOLDER, leftIn, publicUrlFor, renderDir, renderText } from '../scripts/renderPublicCore.mjs';

describe('renderText', () => {
  it('puts the hub origin in place of every placeholder', () => {
    const text = `HUB=\${RT_HUB:-${PLACEHOLDER}}\ncurl ${PLACEHOLDER}/cloud/kit.sh\n`;
    expect(renderText(text, 'https://rt.example.com')).toBe('HUB=${RT_HUB:-https://rt.example.com}\ncurl https://rt.example.com/cloud/kit.sh\n');
  });
});

describe('publicUrlFor', () => {
  it('takes vars.PUBLIC_URL without a trailing slash; localhost is fine for a local build', () => {
    expect(publicUrlFor({ vars: { PUBLIC_URL: 'https://rt.example.com/' } })).toBe('https://rt.example.com');
    expect(publicUrlFor({ vars: { PUBLIC_URL: 'http://localhost:8787' } })).toBe('http://localhost:8787');
  });

  it('refuses a missing or non-origin value', () => {
    expect(() => publicUrlFor({ vars: {} })).toThrow(/PUBLIC_URL/);
    expect(() => publicUrlFor({ vars: { PUBLIC_URL: 'https://rt.example.com/path' } })).toThrow(/PUBLIC_URL/);
  });
});

describe('renderDir and leftIn', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('renders only the files holding the placeholder, in nested folders, and then finds none left', () => {
    dir = mkdtempSync(join(tmpdir(), 'render-public-'));
    mkdirSync(join(dir, 'cloud'));
    writeFileSync(join(dir, 'cloud', 'lead.sh'), `HUB=${PLACEHOLDER}\n`);
    writeFileSync(join(dir, 'index.html'), '<html></html>');
    expect(leftIn(dir)).toEqual(['cloud/lead.sh']);
    expect(renderDir(dir, 'https://rt.example.com')).toEqual(['cloud/lead.sh']);
    expect(readFileSync(join(dir, 'cloud', 'lead.sh'), 'utf8')).toBe('HUB=https://rt.example.com\n');
    expect(readFileSync(join(dir, 'index.html'), 'utf8')).toBe('<html></html>');
    expect(leftIn(dir)).toEqual([]);
  });
});

describe('committed cloud files', () => {
  it('name the hub only through the placeholder', () => {
    for (const name of ['kit.sh', 'lead.sh', 'bootstrap.sh', 'docker-host.sh', 'routine-prompt.txt']) {
      const text = readFileSync(join('web/public/cloud', name), 'utf8');
      expect(text, name).not.toMatch(/https:\/\/[a-z0-9.-]+\/cloud\//);
    }
    expect(readFileSync('web/public/cloud/lead.sh', 'utf8')).toContain(`HUB=\${RT_HUB:-${PLACEHOLDER}}`);
    expect(readFileSync('web/public/cloud/kit.sh', 'utf8')).toContain(`HUB=\${RT_HUB:-${PLACEHOLDER}}`);
  });
});
