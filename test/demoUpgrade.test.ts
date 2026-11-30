import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { AppError, type Env as WorkerEnv } from '../src/env';
import { api } from '../src/routes/api';
import { DEMO_TOOLS } from '../src/mcp/demoTools';
import { sanitizeMetrics, type PageMetrics } from '../src/services/demoCrawl';
import { CONFIG_KEY } from '../src/services/demoGrowthConfig';
import { scoreDemoWeek } from '../src/services/demoScoreRun';
import { TITLE_PREFIX, fileDemoUpgrades, pickDimension, runDemoFiling } from '../src/services/demoUpgrade';
import { INDUSTRY_FEATURES } from '../src/services/industryChecklist';
import { setSetting } from '../src/services/settings';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv as bareEnv } from './d1';

const SEED = readFileSync(new URL('../migrations/0137_project_demos.sql', import.meta.url), 'utf8');
const NOW = Date.parse('2026-11-27T05:00:00Z'); // Friday, 2026-W48 in Vietnam
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
type Env = ReturnType<typeof bareEnv>;

async function testEnv(vars: Record<string, string> = {}): Promise<Env> {
  const env = bareEnv(vars);
  for (const id of ['pad-order', 'sea-pms', 'acme-checkin']) {
    await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
      VALUES (?, ?, 'sr', '', '', NULL, 1, 10, '2026-11-01T00:00:00.000Z')`).bind(id, id).run();
  }
  for (const stmt of SEED.split(/;\s*\n/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter((s) => /^INSERT/i.test(s))) await env.DB.prepare(stmt).run();
  // The registry routes the fixtures below crawl, so their runs count as finished.
  for (const [project, routes] of [['pad-order', '[{"name":"home","path":"/"},{"name":"orders","path":"/orders"}]'], ['acme-checkin', '[{"name":"home","path":"/"}]']]) {
    await env.DB.prepare("UPDATE project_demos SET spec = json_set(spec, '$.routes', json(?)) WHERE project_id = ?").bind(routes, project).run();
  }
  return env;
}
const labels = (domain: keyof typeof INDUSTRY_FEATURES) => INDUSTRY_FEATURES[domain].map((f) => f.keywords[0]);
const metrics = (over: Record<string, unknown> = {}): PageMetrics => sanitizeMetrics({
  lcp_ms: 1200, cls: 0.02, axe: { critical: 0, serious: 0, moderate: 0, minor: 0, rules: [] }, console_errors: 0, console_signatures: [],
  tokens: { css_vars: 200, font_families: 2, font_sizes: 6, text_colors: 5, bg_colors: 6, radii: 4, spacing_values: 8, off_grid_ratio: 0.05, dark_mode: true },
  ux: { small_targets: 0, tiny_text: 0, overflow_x: false, h1: 1, has_main: true, has_nav: true, interactive: 20 }, ...over,
});
const badUx = { small_targets: 14, tiny_text: 20, overflow_x: true, h1: 0, has_main: false, has_nav: true, interactive: 20 };

async function crawl(env: Env, project: string, runId: string, week: string, pages: Array<{ route: string; viewport: string; metrics: PageMetrics }>) {
  for (const p of pages) {
    const key = `demo-crawls/${project}/${week}/${runId}/${p.route}-${p.viewport}.png`;
    await env.FILES.put(key, PNG.buffer.slice(0) as ArrayBuffer, { httpMetadata: { contentType: 'image/png' } });
    await env.DB.prepare(`INSERT INTO demo_crawl_pages (project_id, week, run_id, runner, route, viewport, login_ok, status, metrics, r2_key, error, actor, created_at)
      VALUES (?, ?, ?, 'imac', ?, ?, 1, 'ok', ?, ?, NULL, 'AI', '2026-11-26T01:00:00Z')`).bind(project, week, runId, p.route, p.viewport, JSON.stringify(p.metrics), key).run();
  }
}
/** pad-order: the orders page breaks on both sizes (UX weak, also the function list is short); checkin is clean. */
async function seed(env: Env) {
  const pda = metrics({ labels: labels('fnb_spa_pos').slice(0, 3) });
  await crawl(env, 'pad-order', 'run-pda-1', '2026-W48', [
    { route: 'home', viewport: 'desktop', metrics: pda }, { route: 'home', viewport: 'mobile', metrics: pda },
    { route: 'orders', viewport: 'desktop', metrics: metrics({ ux: badUx, labels: [] }) }, { route: 'orders', viewport: 'mobile', metrics: metrics({ ux: badUx, labels: [] }) },
  ]);
  const ok = metrics({ labels: labels('online_checkin') });
  await crawl(env, 'acme-checkin', 'run-ci-1', '2026-W48', [{ route: 'home', viewport: 'desktop', metrics: ok }, { route: 'home', viewport: 'mobile', metrics: ok }]);
  for (const project of ['pad-order', 'acme-checkin']) await scoreDemoWeek(ctxOf(env, AGENT), { project, use_model: false }, NOW);
}
const card = async (env: Env, project: string, week = '2026-W48') =>
  env.DB.prepare("SELECT score, filed FROM project_scorecards WHERE project_id = ? AND week = ? AND kind = 'demo'").bind(project, week).first<{ score: number; filed: string }>();

describe('auto-filed demo upgrades (RT-1407 slice 5)', () => {
  it('names missing functions once, and files none when the crawl does not reach the flows', async () => {
    const thin = metrics({ labels: [] });
    const pages = [{ route: 'home', viewport: 'desktop', metrics: thin }, { route: 'home', viewport: 'mobile', metrics: thin }];
    const env = await testEnv();
    await crawl(env, 'acme-checkin', 'run-ci-2', '2026-W48', pages);
    await scoreDemoWeek(ctxOf(env, AGENT), { project: 'acme-checkin', use_model: false }, NOW);
    const run = await runDemoFiling(env, NOW);
    expect(run.filed).toMatchObject([{ project: 'acme-checkin', dimension: 'function' }]);
    const req = await env.DB.prepare('SELECT description FROM requests WHERE id = ?').bind(Number(run.filed[0].request.slice(3))).first<{ description: string }>();
    expect(req!.description.match(/Chức năng còn thiếu so với chuẩn ngành/g)).toHaveLength(1);
    expect(req!.description).not.toContain('missing against industry leaders');

    const entry = await testEnv();
    await entry.DB.prepare("UPDATE project_demos SET spec = json_set(spec, '$.reaches_flows', json('false')) WHERE project_id = 'acme-checkin'").run();
    await crawl(entry, 'acme-checkin', 'run-ci-3', '2026-W48', pages);
    const scored = await scoreDemoWeek(ctxOf(entry, AGENT), { project: 'acme-checkin', use_model: false }, NOW);
    expect(scored.scorecard?.dimensions.function.measured).toBe(false);
    expect((await runDemoFiling(entry, NOW)).filed).toEqual([]);
  });

  it('files one approved request for the weakest UI/UX dimension with the crawl pictures and industry leaders', async () => {
    const env = await testEnv();
    await seed(env);
    expect((await card(env, 'pad-order'))!.score).toBeLessThan(85);
    const run = await runDemoFiling(env, NOW);
    expect(run.filed).toHaveLength(1);
    const [filed] = run.filed;
    expect(filed).toMatchObject({ project: 'pad-order', dimension: 'ux_flows' });
    expect(run.skipped).toEqual([{ project: 'acme-checkin', reason: 'score_ok' }]);
    const id = Number(filed.request.slice(3));
    const req = await env.DB.prepare('SELECT title, status, description, acceptance_criteria FROM requests WHERE id = ?').bind(id).first<Record<string, string>>();
    expect(req!.title).toBe(`${TITLE_PREFIX} pad-order: Luồng UX (2026-W48)`);
    expect(req!.status).not.toBe('submitted');
    expect(req!.description).toContain('Mục yếu nhất: Luồng UX');
    expect(req!.description).toContain('orders (mobile)');
    expect(req!.description).toMatch(/Tham chiếu chuẩn ngành[\s\S]*\(https:\/\/[^)]+\)/);
    expect(req!.acceptance_criteria).toContain('Ảnh SAU');
    const { results: files } = await env.DB.prepare('SELECT filename, content_type, size, r2_key FROM attachments WHERE request_id = ? ORDER BY filename').bind(id).all<Record<string, string | number>>();
    expect(files.map((f) => f.filename)).toEqual(['pad-order-2026-W48-orders-desktop.png', 'pad-order-2026-W48-orders-mobile.png']);
    expect(filed.shots).toBe(2);
    for (const f of files) {
      expect(f).toMatchObject({ content_type: 'image/png', size: PNG.byteLength });
      expect(String(f.r2_key)).toMatch(new RegExp(`^requests/${id}/`));
      expect(await env.FILES.get(String(f.r2_key))).not.toBeNull();
    }
    expect(JSON.parse((await card(env, 'pad-order'))!.filed)).toEqual([filed.request]);
  });

  it('never files twice in a week nor while the project has one open, and keeps to max_open', async () => {
    const env = await testEnv();
    await seed(env);
    await runDemoFiling(env, NOW);
    expect((await runDemoFiling(env, NOW)).skipped).toContainEqual({ project: 'pad-order', reason: 'week_cap' });
    // Next week: the request of W48 is still open.
    const next = NOW + 7 * 86_400_000;
    await crawl(env, 'pad-order', 'run-pda-2', '2026-W49', [{ route: 'home', viewport: 'desktop', metrics: metrics() }, { route: 'orders', viewport: 'desktop', metrics: metrics({ ux: badUx, labels: [] }) }]);
    await scoreDemoWeek(ctxOf(env, AGENT), { project: 'pad-order', use_model: false }, next);
    const later = await runDemoFiling(env, next);
    expect(later.filed).toEqual([]);
    expect(later.skipped[0]).toMatchObject({ project: 'pad-order', reason: 'open_upgrade' });
    const open = await env.DB.prepare('SELECT COUNT(*) AS n FROM requests WHERE title LIKE ?').bind(`${TITLE_PREFIX}%`).first<{ n: number }>();
    expect(open!.n).toBe(1);
  });

  it('obeys the filing pause, a zero weekly cap, max_open and file_below', async () => {
    const env = await testEnv();
    await seed(env);
    await setSetting(env, CONFIG_KEY, JSON.stringify({ filing_paused: true }), 'now');
    expect((await runDemoFiling(env, NOW)).paused).toBeTruthy();
    await setSetting(env, CONFIG_KEY, JSON.stringify({ rts_per_project_week: 0 }), 'now');
    expect((await runDemoFiling(env, NOW)).skipped).toContainEqual({ project: 'pad-order', reason: 'week_cap' });
    await setSetting(env, CONFIG_KEY, JSON.stringify({ max_open: 0 }), 'now');
    expect((await runDemoFiling(env, NOW)).skipped).toContainEqual({ project: 'pad-order', reason: 'max_open' });
    await setSetting(env, CONFIG_KEY, JSON.stringify({ file_below: 50 }), 'now');
    expect((await runDemoFiling(env, NOW)).skipped).toContainEqual({ project: 'pad-order', reason: 'score_ok' });
    await setSetting(env, CONFIG_KEY, JSON.stringify({ paused: false }), 'now');
    expect((await fileDemoUpgrades(ctxOf(env, OWNER), { project: 'pad-order' }, NOW)).filed).toHaveLength(1);
  });

  it('picks UI/UX before function and only dimensions under weak_share; team only', async () => {
    const dims = (r: Record<string, number>) => ({ dimensions: Object.fromEntries(Object.entries(r).map(([d, ratio]) => [d, { points: 0, max: 0, ratio, measured: true, notes: [] }])) }) as never;
    expect(pickDimension(dims({ design_system: 0.7, ux_flows: 0.9, function: 0.2, a11y: 1, perf: 1 }), 0.75)).toBe('design_system');
    expect(pickDimension(dims({ design_system: 0.8, ux_flows: 0.9, function: 0.2, a11y: 1, perf: 1 }), 0.75)).toBe('function');
    expect(pickDimension(dims({ design_system: 0.8, ux_flows: 0.9, function: 0.8, a11y: 1, perf: 1 }), 0.75)).toBeNull();
    const env = await testEnv();
    await expect(fileDemoUpgrades(ctxOf(env, PARTNER), {}, NOW)).rejects.toThrow();
    expect(DEMO_TOOLS.map((t) => t.name)).toContain('file_demo_upgrades');
  });

  it('serves the trend, the filed upgrade and the filing bounds to the console (owner only, slice 6)', async () => {
    const env = await testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com', OWNER_EMAILS: 'owner@example.com' });
    await seed(env);
    const run = await runDemoFiling(env, NOW);
    const app = new Hono<{ Bindings: WorkerEnv }>();
    app.onError((error, c) => c.json({ code: String(error) }, error instanceof AppError ? (error.status as 403) : 500));
    app.route('/', api);
    const res = await app.request('/metrics/growth?project=pad-order', {}, env);
    expect(res.status).toBe(200);
    const body = await res.json() as { config: { file_below: number }; scorecards: { projects: Array<{ project: string; trend: Array<{ week: string; filed: string[] }> }> }; ai: { weeks: unknown[] } };
    expect(body.config.file_below).toBe(85);
    expect(body.scorecards.projects.map((p) => p.project)).toEqual(['pad-order']);
    expect(body.scorecards.projects[0]!.trend[0]).toMatchObject({ week: '2026-W48', filed: [run.filed[0]!.request] });
    expect(body.ai.weeks).toHaveLength(8);
    await env.DB.prepare("INSERT INTO users (email, name, org, role, active, created_at) VALUES ('an@acme.example', 'An', 'acme', 'partner', 1, '2026-11-01T00:00:00Z')").run();
    expect((await app.request('/metrics/growth', { headers: { 'X-Dev-User': 'an@acme.example' } }, env)).status).toBe(403);
  });
});
