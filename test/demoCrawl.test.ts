import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEMO_TOOLS } from '../src/mcp/demoTools';
import { TOOLS } from '../src/mcp/tools';
import {
  DEFAULT_MASK, cleanLabels, isRequestAllowed, loginKeys, parseDemoSpec, redactSignature, sanitizeMetrics, type DemoSpec,
} from '../src/services/demoCrawl';
import { listDemoCrawls, latestCrawl, recordDemoCrawl } from '../src/services/demoCrawlStore';
import { getDemoRegistry, listDemos, setProjectDemo } from '../src/services/demoRegistry';
import { CONFIG_KEY, DEFAULTS, getGrowthConfig, growthPause, readGrowthConfig, setGrowthConfig } from '../src/services/demoGrowthConfig';
import { setSetting } from '../src/services/settings';
import { encodePng } from '../scripts/ui-check/png.mjs';
import { base32Decode, msToNextWindow, totp } from '../scripts/demo-crawl/totp.mjs';
import { AGENT, OWNER, PARTNER, VIEWER, ctxOf, testEnv as bareEnv } from './d1';

/** The fake D1 has no seeded projects, so the 0137 seed rows (WHERE EXISTS) are replayed once the projects exist. */
const SEED = readFileSync(new URL('../migrations/0137_project_demos.sql', import.meta.url), 'utf8');
async function testEnv() {
  const env = bareEnv();
  for (const id of ['pad-order', 'sea-pms', 'acme-checkin', 'app-einvoice']) {
    await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
      VALUES (?, ?, 'sr', '', '', NULL, 1, 10, '2026-11-01T00:00:00.000Z')`).bind(id, id).run();
  }
  for (const stmt of SEED.split(/;\s*\n/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter((s) => /^INSERT/i.test(s))) await env.DB.prepare(stmt).run();
  return env;
}

const SPEC = {
  base_url: 'https://demo.example.com',
  domain: 'hotel_pms',
  privacy: 'mask_data',
  login: [{ goto: '/login' }, { fill: '#user', key: 'DEMO_USER' }, { fill: '#pw', key: 'DEMO_PASSWORD' }, { click: 'button[type=submit]' }, { wait_away: '/login' }],
  post_allow: ['/api/v1/auth'],
  routes: [{ name: 'dashboard', path: '/dashboard' }, { name: 'rooms', path: '/rooms' }],
};
const tinyPng = (): string => {
  const data = new Uint8Array(4 * 3 * 4).fill(200);
  return encodePng({ width: 4, height: 3, data }).toString('base64');
};

describe('parseDemoSpec', () => {
  it('accepts a valid spec and fills defaults', () => {
    const spec = parseDemoSpec(SPEC);
    expect(spec.base_url).toBe('https://demo.example.com');
    expect(spec.mask).toEqual([]);
    expect(spec.reaches_flows).toBe(true);
    expect(parseDemoSpec({ ...SPEC, reaches_flows: false }).reaches_flows).toBe(false);
    expect(loginKeys(spec.login)).toEqual(['DEMO_USER', 'DEMO_PASSWORD']);
  });

  it.each([
    ['plain http', { ...SPEC, base_url: 'http://demo.example.com' }],
    ['a path in the base url', { ...SPEC, base_url: 'https://demo.example.com/app' }],
    ['writes allowed without a sign-in', { ...SPEC, login: [] }],
    ['a route named login', { ...SPEC, routes: [{ name: 'login', path: '/x' }] }],
    ['a repeated route name', { ...SPEC, routes: [{ name: 'a', path: '/a' }, { name: 'a', path: '/b' }] }],
    ['no routes', { ...SPEC, routes: [] }],
    ['an unknown privacy mode', { ...SPEC, privacy: 'none' }],
    ['a lower-case kit key', { ...SPEC, login: [{ fill: '#u', key: 'demo_user' }] }],
    ['an unknown step', { ...SPEC, login: [{ eval: 'alert(1)' }] }],
    ['a route path off the origin', { ...SPEC, routes: [{ name: 'x', path: 'https://evil.example.com/' }] }],
    ['reaches_flows that is not true or false', { ...SPEC, reaches_flows: 'no' }],
  ])('refuses %s', (_label, raw) => {
    expect(() => parseDemoSpec(raw)).toThrow();
  });

  it('the seeded demos of PadOrder, PMS and Check-In parse', async () => {
    const { demos, broken } = await listDemos(ctxOf(await testEnv(), OWNER));
    expect(broken).toEqual([]);
    const byProject = Object.fromEntries(demos.map((d) => [d.project, d]));
    expect(Object.keys(byProject).sort()).toEqual(['acme-checkin', 'pad-order', 'sea-pms']);
    expect(byProject['pad-order'].keys).toEqual(['PDA_DEMO_OWNER_PIN']);
    expect(byProject['sea-pms'].spec.privacy).toBe('redact_text');
    expect(byProject['acme-checkin'].keys).toEqual([]);
    expect(byProject['acme-checkin'].spec.post_allow).toEqual([]);
    for (const demo of demos) expect(demo.read_only).toBe(true);
  });
});

describe('isRequestAllowed', () => {
  const spec = parseDemoSpec(SPEC) as DemoSpec;
  it.each([
    ['GET', 'https://demo.example.com/rooms', true],
    ['HEAD', 'https://cdn.example.net/font.woff2', true],
    ['POST', 'https://demo.example.com/api/v1/auth', true],
    ['POST', 'https://demo.example.com/api/v1/auth/login', true],
    ['POST', 'https://demo.example.com/api/v1/authority', false],
    ['POST', 'https://demo.example.com/api/v1/rooms', false],
    ['PUT', 'https://demo.example.com/api/v1/auth', true],
    ['POST', 'https://evil.example.com/api/v1/auth', false],
    ['DELETE', 'https://demo.example.com/api/v1/rooms/1', false],
    ['POST', 'not a url', false],
  ])('%s %s -> %s', (method, url, allowed) => {
    expect(isRequestAllowed(spec, method, url)).toBe(allowed);
  });
});

describe('labels, signatures and metrics', () => {
  it('cleanLabels drops anything that could carry data', () => {
    expect(cleanLabels(['Reservations', 'Room 101', 'an@acme.example', 'x', 'Reservations', ' Night audit '])).toEqual(['Reservations', 'Night audit']);
    expect(cleanLabels('nope')).toEqual([]);
  });

  it('redactSignature keeps the shape, never ids, emails, quoted text or digits', () => {
    const out = redactSignature('TypeError at https://demo.example.com/api/v1/guests/12345?name=An: "Nguyen Van A" an@acme.example failed 503');
    expect(out).not.toMatch(/12345|Nguyen|an@acme|name=An|503/);
    expect(out).toContain('TypeError');
    expect(out.length).toBeLessThanOrEqual(160);
  });

  it('sanitizeMetrics clamps numbers and drops unknown fields', () => {
    const m = sanitizeMetrics({ lcp_ms: -5, cls: 99, inp_ms: 'fast', console_errors: 3.7, blocked_writes: 2, secret: 'x', axe: { critical: 1, serious: 2, rules: ['color-contrast', 'x'.repeat(200)] }, console_signatures: ['Error 42 at "Ann"'], labels: ['Arrivals', 'Phone 0909'] });
    expect(m.lcp_ms).toBeNull();
    expect(m.cls).toBeLessThanOrEqual(10);
    expect(m.inp_ms).toBeNull();
    expect(m.console_errors).toBe(4); // rounded
    expect(m).not.toHaveProperty('secret');
    expect(m.axe?.serious).toBe(2);
    expect(m.console_signatures[0]).not.toMatch(/42|Ann/);
    expect(m.labels).toEqual(['Arrivals']);
  });

  it('the default mask covers tables, grids and every form field', () => {
    expect(DEFAULT_MASK).toEqual(expect.arrayContaining(['table tbody', 'input', 'textarea', 'select']));
  });
});

describe('demo registry', () => {
  it('owner sets an entry; agent reads it; partner and viewer are refused', async () => {
    const env = await testEnv();
    await setProjectDemo(ctxOf(env, OWNER), { project: 'app-einvoice', spec: SPEC });
    const { demos } = await getDemoRegistry(ctxOf(env, AGENT), { project: 'app-einvoice' });
    expect(demos.length).toBe(1);
    await expect(getDemoRegistry(ctxOf(env, PARTNER), {})).rejects.toThrow();
    await expect(getDemoRegistry(ctxOf(env, VIEWER), {})).rejects.toThrow();
    await expect(setProjectDemo(ctxOf(env, PARTNER), { project: 'pad-order', spec: SPEC })).rejects.toThrow();
  });

  it('refuses read_only false, an unknown project and a bad spec', async () => {
    const ctx = ctxOf(await testEnv(), OWNER);
    await expect(setProjectDemo(ctx, { project: 'pad-order', spec: SPEC, read_only: false })).rejects.toThrow(/read_only/);
    await expect(setProjectDemo(ctx, { project: 'no-such', spec: SPEC })).rejects.toThrow(/Unknown project/);
    await expect(setProjectDemo(ctx, { project: 'pad-order', spec: { ...SPEC, base_url: 'ftp://x' } })).rejects.toThrow();
  });

  it('replaces an entry and can disable it', async () => {
    const env = await testEnv();
    await setProjectDemo(ctxOf(env, AGENT), { project: 'pad-order', spec: SPEC, enabled: false });
    const [entry] = (await listDemos(ctxOf(env, OWNER), 'pad-order')).demos;
    expect(entry.enabled).toBe(false);
    expect(entry.spec.base_url).toBe('https://demo.example.com');
    expect(entry.updated_by).toBe(AGENT.name);
  });
});

describe('demo crawl records', () => {
  const NOW = Date.parse('2026-11-27T03:00:00Z'); // Friday of ISO week 48 in Vietnam
  const RUN = 'a1b2c3d4-e5f6-4711-8000-000000000001';

  it('stores the masked shots in R2 under the hub week and lists the run', async () => {
    const env = await testEnv();
    const ctx = ctxOf(env, AGENT);
    await setProjectDemo(ctx, { project: 'sea-pms', spec: SPEC });
    const out = await recordDemoCrawl(ctx, {
      project: 'sea-pms', run_id: RUN, runner: 'imac-test', route: 'dashboard', login_ok: true,
      shots: [
        { viewport: 'desktop', png_base64: tinyPng(), metrics: { lcp_ms: 1200, cls: 0.02, console_errors: 1, axe: { critical: 0, serious: 1, moderate: 0, minor: 0, rules: ['color-contrast'] } } },
        { viewport: 'mobile', error: 'answered 500' },
      ],
    }, NOW);
    expect(out.week).toBe('2026-W48');
    expect(out.shots).toEqual([
      { viewport: 'desktop', status: 'ok', r2_key: 'demo-crawls/sea-pms/2026-W48/a1b2c3d4-e5f/dashboard-desktop.png' },
      { viewport: 'mobile', status: 'error', r2_key: null },
    ]);
    expect(await env.FILES.get('demo-crawls/sea-pms/2026-W48/a1b2c3d4-e5f/dashboard-desktop.png')).not.toBeNull();
    const pages = await latestCrawl(ctx, 'sea-pms', '2026-W48');
    expect(pages.map((p) => `${p.route}:${p.viewport}:${p.status}`).sort()).toEqual(['dashboard:desktop:ok', 'dashboard:mobile:error']);
    expect(pages.find((p) => p.viewport === 'desktop')?.metrics.lcp_ms).toBe(1200);
    const { runs } = await listDemoCrawls(ctx, { project: 'sea-pms' });
    expect(runs[0]).toMatchObject({ project: 'sea-pms', run_id: RUN, login_ok: true });
  });

  it('a retry of the same run, route and viewport replaces the row', async () => {
    const env = await testEnv();
    const ctx = ctxOf(env, AGENT);
    await setProjectDemo(ctx, { project: 'sea-pms', spec: SPEC });
    const base = { project: 'sea-pms', run_id: RUN, route: 'rooms', login_ok: true };
    await recordDemoCrawl(ctx, { ...base, shots: [{ viewport: 'desktop', error: 'timeout' }] }, NOW);
    await recordDemoCrawl(ctx, { ...base, shots: [{ viewport: 'desktop', png_base64: tinyPng() }] }, NOW);
    const pages = await latestCrawl(ctx, 'sea-pms', '2026-W48');
    expect(pages.filter((p) => p.route === 'rooms').map((p) => p.status)).toEqual(['ok']);
  });

  it.each([
    ['a route outside the registry', { route: 'admin' }],
    ['a bad run id', { run_id: 'x' }],
    ['no shots', { shots: [] }],
    ['a repeated viewport', { shots: [{ viewport: 'desktop', error: 'a' }, { viewport: 'desktop', error: 'b' }] }],
    ['a shot with neither picture nor error', { shots: [{ viewport: 'mobile' }] }],
    ['a picture that is not a PNG', { shots: [{ viewport: 'mobile', png_base64: Buffer.from('GIF89a....').toString('base64') }] }],
  ])('refuses %s', async (_label, patch) => {
    const ctx = ctxOf(await testEnv(), AGENT);
    const input = { project: 'pad-order', run_id: RUN, route: 'board', login_ok: true, shots: [{ viewport: 'desktop', error: 'x' }], ...patch };
    await expect(recordDemoCrawl(ctx, input, NOW)).rejects.toThrow();
  });

  it('a sign-in failure is recorded under the login route; partners cannot record', async () => {
    const env = await testEnv();
    const out = await recordDemoCrawl(ctxOf(env, AGENT), { project: 'pad-order', run_id: RUN, route: 'login', login_ok: false, shots: [{ viewport: 'desktop', error: 'sign-in failed: answered 503' }] }, NOW);
    expect(out.shots[0].status).toBe('error');
    await expect(recordDemoCrawl(ctxOf(env, PARTNER), { project: 'pad-order', run_id: RUN, route: 'login', shots: [{ viewport: 'desktop', error: 'x' }] }, NOW)).rejects.toThrow();
  });
});

describe('demo growth config', () => {
  it('defaults apply until set; a change keeps the other fields; null restores a default', async () => {
    const env = await testEnv();
    expect((await readGrowthConfig(env)).config).toEqual(DEFAULTS);
    await setGrowthConfig(ctxOf(env, OWNER), { config: { model_weekly_usd: 1.5, file_below: 80 } });
    await setGrowthConfig(ctxOf(env, AGENT), { config: { file_below: null, filing_paused: true } });
    const { config, parts } = await getGrowthConfig(ctxOf(env, AGENT));
    expect(config).toMatchObject({ model_weekly_usd: 1.5, file_below: DEFAULTS.file_below, filing_paused: true });
    expect(parts.filing).toEqual({ paused: true, reason: 'demo_growth.filing_paused' });
    expect(parts.crawl.paused).toBe(false);
  });

  it.each([
    ['more than one request per project per week (ADR 0140)', { rts_per_project_week: 2 }],
    ['more than 8 open (ADR 0140)', { max_open: 9 }],
    ['a negative cost cap', { model_weekly_usd: -1 }],
    ['an unknown field', { anything: 1 }],
    ['a non-boolean switch', { paused: 'yes' }],
  ])('refuses %s', async (_label, config) => {
    await expect(setGrowthConfig(ctxOf(await testEnv(), OWNER), { config })).rejects.toThrow();
  });

  it('partners can neither read nor set it', async () => {
    const env = await testEnv();
    await expect(getGrowthConfig(ctxOf(env, PARTNER))).rejects.toThrow();
    await expect(setGrowthConfig(ctxOf(env, PARTNER), { config: { paused: true } })).rejects.toThrow();
  });

  it('an unreadable value pauses every part; the registry tells the runner', async () => {
    const env = await testEnv();
    await setSetting(env, CONFIG_KEY, '{broken', '2026-11-27T00:00:00Z');
    expect((await growthPause(env, 'crawl')).paused).toBe(true);
    const registry = await getDemoRegistry(ctxOf(env, AGENT), {});
    expect(registry.crawl_paused).toBe(true);
    await setGrowthConfig(ctxOf(env, OWNER), { config: { crawl_paused: false } });
    expect((await getDemoRegistry(ctxOf(env, AGENT), {})).crawl_paused).toBe(false);
  });

  it('the autonomy pause stops the loop too', async () => {
    const env = await testEnv();
    await setSetting(env, 'autonomy_pause', JSON.stringify({ paused: true, reason: 'test' }), '2026-11-27T00:00:00Z');
    expect(await growthPause(env, 'filing')).toEqual({ paused: true, reason: 'autonomy pause: test' });
  });
});

describe('MCP wiring', () => {
  it('registers the demo tools', () => {
    const names = DEMO_TOOLS.map((t) => t.name);
    expect(names).toEqual(['get_demo_registry', 'set_project_demo', 'record_demo_crawl', 'list_demo_crawls', 'get_demo_growth_config', 'set_demo_growth_config', 'get_demo_scorecards', 'score_demo_week', 'get_ai_growth', 'file_demo_upgrades']);
    for (const name of names) expect(TOOLS.some((t) => t.name === name)).toBe(true);
  });
});

describe('totp (RFC 6238, SHA-1)', () => {
  // RFC 6238 appendix B secret "12345678901234567890" in base32, 8 digits.
  const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  it.each([[59, '94287082'], [1111111109, '07081804'], [1234567890, '89005924'], [2000000000, '69279037']])('t=%i -> %s', (t, code) => {
    expect(totp(SECRET, t * 1000, 30, 8)).toBe(code);
  });
  it('decodes base32 with spaces and padding and counts down to the next window', () => {
    expect(Buffer.from(base32Decode('mzxw 6ytb oi======')).toString()).toBe('foobar');
    expect(msToNextWindow(30_000 * 10 + 12_000)).toBe(18_000);
  });
});
