import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module without types
import { hubUrl, publicUrlOf, resolveHubUrl } from '../scripts/hubUrl.mjs';

const config = (url: string) => `// GENERATED\n${JSON.stringify({ vars: { PUBLIC_URL: url } })}\n`;

describe('resolveHubUrl', () => {
  it('takes the variable from the environment first, without a trailing slash', () => {
    expect(resolveHubUrl({ RT_URL: 'https://rt.example.com/' }, 'RT_URL', config('https://other.example.com'))).toBe('https://rt.example.com');
  });

  it('falls back to the https PUBLIC_URL of the rendered wrangler.jsonc', () => {
    expect(resolveHubUrl({}, 'RT_URL', config('https://rt.example.com'))).toBe('https://rt.example.com');
  });

  it('never falls back to a template-only config (localhost) and names the variable', () => {
    expect(() => resolveHubUrl({}, 'RT_PUBLIC_URL', config('http://localhost:8787'))).toThrow(/RT_PUBLIC_URL is not set/);
    expect(() => resolveHubUrl({ RT_URL: ' ' }, 'RT_URL', '')).toThrow(/RT_URL is not set/);
  });

  it('refuses a config it cannot parse instead of guessing', () => {
    expect(() => publicUrlOf('{ not json')).toThrow();
  });
});

describe('hubUrl', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('reads wrangler.jsonc of the given checkout', () => {
    dir = mkdtempSync(join(tmpdir(), 'hub-url-'));
    writeFileSync(join(dir, 'wrangler.jsonc'), config('https://rt.example.com'));
    expect(hubUrl('RT_URL', { env: {}, root: dir })).toBe('https://rt.example.com');
  });

  it('stops with one clear line when the checkout has no rendered config', () => {
    dir = mkdtempSync(join(tmpdir(), 'hub-url-'));
    expect(() => hubUrl('RT_URL', { env: {}, root: dir })).toThrow(/RT_URL is not set/);
  });
});
