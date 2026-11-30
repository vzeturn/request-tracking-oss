import { forbidden, invalid } from '../env';
import type { Ctx } from './context';
import { LOGIN_ROUTE, isDemoViewport, sanitizeMetrics, type DemoViewport, type PageMetrics } from './demoCrawl';
import { listDemos } from './demoRegistry';
import { decodePng, type DecodedPng } from './uiCheckStore';
import { vietnamWeek } from './uiReview';

/**
 * Demo crawl records (RT-1407 slice 1, ADR 0152): the hub side of scripts/demo-crawl/run.mjs. One call per route with
 * its desktop and mobile shots; the hub checks the route is in the project's registry, keeps bounded measurements
 * (sanitizeMetrics) and stores the masked pictures in R2 under demo-crawls/<project>/<week>/. The ISO week (Vietnam
 * calendar) is the hub's, never the runner's. A retry of the same run, route and viewport replaces the row.
 */

const RUN_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const RUNNER_RE = /^[A-Za-z0-9._:-]{1,40}$/;

interface ShotIn { viewport: DemoViewport; png: DecodedPng | null; metrics: PageMetrics; error: string | null }

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

async function shotOf(raw: unknown, index: number): Promise<ShotIn> {
  const input = record(raw);
  if (!isDemoViewport(input.viewport)) throw invalid(`shots[${index}].viewport must be desktop or mobile.`);
  const png = input.png_base64 === undefined || input.png_base64 === null ? null : await decodePng(input.png_base64, `shots[${index}].png_base64`);
  const error = typeof input.error === 'string' && input.error.trim() !== '' ? input.error.trim().slice(0, 300) : null;
  if (!png && !error) throw invalid(`shots[${index}] needs png_base64 or an error.`);
  return { viewport: input.viewport, png, metrics: sanitizeMetrics(input.metrics), error };
}

export async function recordDemoCrawl(ctx: Ctx, input: Record<string, unknown>, now = Date.now()) {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const project = typeof input.project === 'string' ? input.project.trim() : '';
  const [demo] = (await listDemos(ctx, project)).demos;
  if (!demo) throw invalid(`Project ${project || '(none)'} has no demo in the registry (set_project_demo).`);
  const runId = typeof input.run_id === 'string' && RUN_ID_RE.test(input.run_id) ? input.run_id : null;
  if (!runId) throw invalid('run_id must be 8-64 letters, digits or hyphens (one per crawl).');
  const runner = typeof input.runner === 'string' && RUNNER_RE.test(input.runner) ? input.runner : ctx.actor.name.slice(0, 40);
  const route = typeof input.route === 'string' ? input.route : '';
  if (route !== LOGIN_ROUTE && !demo.spec.routes.some((r) => r.name === route)) throw invalid(`route "${route}" is not in the ${project} demo routes.`);
  const loginOk = input.login_ok === true;
  if (!Array.isArray(input.shots) || input.shots.length === 0 || input.shots.length > 2) throw invalid('shots must hold 1-2 entries (desktop, mobile).');
  const shots = await Promise.all(input.shots.map(shotOf));
  if (new Set(shots.map((s) => s.viewport)).size !== shots.length) throw invalid('shots repeat a viewport.');
  const { week } = vietnamWeek(now);
  const at = new Date(now).toISOString();
  const stored: Array<{ viewport: DemoViewport; status: 'ok' | 'error'; r2_key: string | null }> = [];
  for (const shot of shots) {
    let key: string | null = null;
    if (shot.png) {
      key = `demo-crawls/${project}/${week}/${runId.slice(0, 12)}/${route}-${shot.viewport}.png`;
      const { bytes } = shot.png;
      await ctx.env.FILES.put(key, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, { httpMetadata: { contentType: 'image/png' } });
    }
    const status = shot.png && !shot.error ? 'ok' : 'error';
    await ctx.env.DB.prepare(
      'INSERT INTO demo_crawl_pages (project_id, week, run_id, runner, route, viewport, login_ok, status, metrics, r2_key, sha256, width, height, error, actor, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, route, viewport) DO UPDATE SET login_ok = excluded.login_ok, ' +
      'status = excluded.status, metrics = excluded.metrics, r2_key = excluded.r2_key, sha256 = excluded.sha256, width = excluded.width, ' +
      'height = excluded.height, error = excluded.error, created_at = excluded.created_at',
    ).bind(project, week, runId, runner, route, shot.viewport, loginOk ? 1 : 0, status, JSON.stringify(shot.metrics), key,
      shot.png?.sha256 ?? null, shot.png?.width ?? null, shot.png?.height ?? null, shot.error, ctx.actor.name, at).run();
    stored.push({ viewport: shot.viewport, status, r2_key: key });
  }
  console.info(JSON.stringify({ event: 'demo_crawl_recorded', project, week, run: runId.slice(0, 12), route, login_ok: loginOk, shots: stored.map((s) => `${s.viewport}:${s.status}`) }));
  return { recorded: true, project, week, route, shots: stored };
}

export interface CrawlPage {
  project: string; week: string; run_id: string; runner: string; route: string; viewport: DemoViewport; login_ok: boolean;
  status: 'ok' | 'error'; metrics: PageMetrics; r2_key: string | null; sha256: string | null; error: string | null; created_at: string;
}
interface PageRow {
  project_id: string; week: string; run_id: string; runner: string; route: string; viewport: DemoViewport; login_ok: number;
  status: 'ok' | 'error'; metrics: string; r2_key: string | null; sha256: string | null; error: string | null; created_at: string;
}

/** A run finished when it recorded every registry route, or stopped at a failed sign-in (an unmeasured week is a result). */
export function crawlFinished(recorded: readonly string[], loginFailed: boolean, routes: readonly string[]): boolean {
  return loginFailed || routes.every((route) => recorded.includes(route));
}

/**
 * The pages of a project's latest run in a week (default: the newest week with a run). Given the registry routes, the latest
 * run that finished: a run that stopped half-way (the hub stopped answering, the runner was killed) never replaces a whole
 * week's score. Shared with the weekly scoring.
 */
export async function latestCrawl(ctx: Pick<Ctx, 'env'>, project: string, week?: string, routes?: readonly string[]): Promise<CrawlPage[]> {
  const { results } = await ctx.env.DB.prepare(
    'SELECT run_id, GROUP_CONCAT(DISTINCT route) AS routes, MIN(login_ok) AS login_ok FROM demo_crawl_pages WHERE project_id = ?' +
      (week ? ' AND week = ?' : '') + ' GROUP BY run_id ORDER BY MAX(id) DESC LIMIT 20',
  ).bind(...(week ? [project, week] : [project])).all<{ run_id: string; routes: string | null; login_ok: number | null }>();
  const run = results.find((r) => !routes || crawlFinished((r.routes ?? '').split(','), r.login_ok === 0, routes));
  return run ? crawlRun(ctx, project, run.run_id) : [];
}

/** The pages of one run. */
export async function crawlRun(ctx: Pick<Ctx, 'env'>, project: string, runId: string): Promise<CrawlPage[]> {
  const { results } = await ctx.env.DB.prepare(
    'SELECT project_id, week, run_id, runner, route, viewport, login_ok, status, metrics, r2_key, sha256, error, created_at FROM demo_crawl_pages WHERE project_id = ? AND run_id = ? ORDER BY route, viewport',
  ).bind(project, runId).all<PageRow>();
  return results.map((row) => {
    let metrics: PageMetrics;
    try {
      metrics = sanitizeMetrics(JSON.parse(row.metrics));
    } catch (error) {
      console.warn(JSON.stringify({ event: 'demo_crawl_metrics_unreadable', project, run: row.run_id, error: String(error) }));
      metrics = sanitizeMetrics({});
    }
    return {
      project: row.project_id, week: row.week, run_id: row.run_id, runner: row.runner, route: row.route, viewport: row.viewport,
      login_ok: row.login_ok === 1, status: row.status, metrics, r2_key: row.r2_key, sha256: row.sha256, error: row.error, created_at: row.created_at,
    };
  });
}

/** Read: the latest run of each demo (or one project, or one week), with per-page measurements; no images. */
export async function listDemoCrawls(ctx: Ctx, input: Record<string, unknown>) {
  if (ctx.actor.kind === 'partner' || ctx.actor.kind === 'viewer') throw forbidden();
  const project = typeof input.project === 'string' && input.project.trim() !== '' ? input.project.trim() : undefined;
  const week = typeof input.week === 'string' && /^\d{4}-W\d{2}$/.test(input.week) ? input.week : undefined;
  const { demos } = await listDemos(ctx, project);
  const runs = [];
  for (const demo of demos) {
    const pages = await latestCrawl(ctx, demo.project, week);
    runs.push({
      project: demo.project, enabled: demo.enabled, week: pages[0]?.week ?? null, run_id: pages[0]?.run_id ?? null,
      login_ok: pages.length > 0 ? pages.every((p) => p.login_ok) : null,
      pages: pages.map(({ project: _p, run_id: _r, week: _w, ...page }) => page),
    });
  }
  return { runs };
}
