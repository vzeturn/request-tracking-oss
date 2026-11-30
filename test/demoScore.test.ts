import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { judgePrompt, readJudgeAnswer, type FeatureJudge } from '../src/ai/featureJudge';
import { DEMO_TOOLS } from '../src/mcp/demoTools';
import { sanitizeMetrics, type PageMetrics } from '../src/services/demoCrawl';
import { CONFIG_KEY } from '../src/services/demoGrowthConfig';
import { DIMENSIONS, p75, scoreDemo, type ScorePage } from '../src/services/demoScore';
import { SPEND_KEY, getDemoScorecards, runDemoScore, scoreDemoWeek, weekSpend } from '../src/services/demoScoreRun';
import { INDUSTRY_FEATURES, matchFeatures } from '../src/services/industryChecklist';
import { getSetting, setSetting } from '../src/services/settings';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv as bareEnv } from './d1';

const SEED = readFileSync(new URL('../migrations/0137_project_demos.sql', import.meta.url), 'utf8');
async function testEnv() {
  const env = bareEnv();
  for (const id of ['pad-order', 'sea-pms', 'acme-checkin']) {
    await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
      VALUES (?, ?, 'sr', '', '', NULL, 1, 10, '2026-11-01T00:00:00.000Z')`).bind(id, id).run();
  }
  for (const stmt of SEED.split(/;\s*\n/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter((s) => /^INSERT/i.test(s))) await env.DB.prepare(stmt).run();
  return env;
}

const NOW = Date.parse('2026-11-27T05:00:00Z'); // Friday, 2026-W48 in Vietnam
const good = (over: Record<string, unknown> = {}): PageMetrics => sanitizeMetrics({
  lcp_ms: 1200, cls: 0.02, axe: { critical: 0, serious: 0, moderate: 0, minor: 0, rules: [] }, console_errors: 0, console_signatures: [],
  tokens: { css_vars: 200, font_families: 2, font_sizes: 6, text_colors: 5, bg_colors: 6, radii: 4, spacing_values: 8, off_grid_ratio: 0.05, dark_mode: true },
  ux: { small_targets: 0, tiny_text: 0, overflow_x: false, h1: 1, has_main: true, has_nav: true, interactive: 20 },
  labels: ['Find your booking', 'Kiosk'], ...over,
});
const page = (route: string, metrics: PageMetrics, viewport = 'desktop'): ScorePage => ({ route, viewport, status: 'ok', metrics, error: null, r2_key: `k/${route}-${viewport}.png` });
const allLabels = (domain: keyof typeof INDUSTRY_FEATURES) => INDUSTRY_FEATURES[domain].map((f) => f.keywords[0]);

async function crawl(env: Awaited<ReturnType<typeof testEnv>>, project: string, runId: string, at: string, pages: Array<{ route: string; viewport?: string; metrics?: PageMetrics; status?: string; error?: string }>) {
  for (const p of pages) {
    await env.DB.prepare(`INSERT INTO demo_crawl_pages (project_id, week, run_id, runner, route, viewport, login_ok, status, metrics, r2_key, error, actor, created_at)
      VALUES (?, '2026-W48', ?, 'imac', ?, ?, 1, ?, ?, ?, ?, 'AI', ?)`).bind(project, runId, p.route, p.viewport ?? 'desktop', p.status ?? 'ok',
      JSON.stringify(p.metrics ?? good()), p.status === 'error' ? null : `demo-crawls/${project}/${p.route}.png`, p.error ?? null, at).run();
  }
}
/** One desktop page per registry route of the seeded demo: a run that finished. */
const everyRoute = (project: string) => {
  const spec = new RegExp(`SELECT '${project}', '(\\{.*\\})', 'migration:0137'`).exec(SEED)?.[1];
  if (!spec) throw new Error(`no seeded demo for ${project}`);
  return (JSON.parse(spec) as { routes: Array<{ name: string }> }).routes.map((r) => ({ route: r.name }));
};
const judgeOf = (found: Array<{ id: string; label: string }>, cost = 0.002) => {
  const calls: unknown[] = [];
  const judge: FeatureJudge = async (request) => {
    calls.push(request);
    return { ok: true, found: readJudgeAnswer(JSON.stringify({ present: found }), request) ?? [], costUsd: cost, model: 'claude-haiku-5-5' };
  };
  return { judge, calls };
};

describe('rubric 100 (scoreDemo)', () => {
  it('weights the five dimensions to 100 and scores a clean demo with the full checklist at 100', () => {
    expect(Object.values(DIMENSIONS).reduce((a, b) => a + b, 0)).toBe(100);
    const card = scoreDemo({ runId: 'r1', domain: 'online_checkin', pages: [page('home', good({ labels: allLabels('online_checkin') })), page('home', good(), 'mobile')] });
    expect(card).toMatchObject({ score: 100, unmeasured: false, pages: 2, pages_ok: 2 });
    expect(card.features.missing).toEqual([]);
  });
  it('takes points for each kind of flaw and names the worst page', () => {
    const bad = good({
      lcp_ms: 6000, cls: 0.4, console_errors: 3, console_signatures: ['TypeError: x is undefined'],
      axe: { critical: 1, serious: 2, moderate: 0, minor: 0, rules: ['color-contrast', 'button-name'] },
      tokens: { css_vars: 0, font_families: 5, font_sizes: 14, text_colors: 20, bg_colors: 25, radii: 10, spacing_values: 30, off_grid_ratio: 0.6, dark_mode: false },
      ux: { small_targets: 12, tiny_text: 15, overflow_x: true, h1: 0, has_main: false, has_nav: false, interactive: 5 },
    });
    const card = scoreDemo({ runId: 'r2', domain: 'hotel_pms', pages: [page('rack', bad), page('rack', bad, 'mobile')] });
    expect(card.score).toBeLessThan(25);
    expect(card.dimensions.perf.notes.join(' ')).toContain('LCP p75 6.0 s');
    expect(card.dimensions.a11y.notes[0]).toContain('color-contrast');
    expect(card.dimensions.ux_flows.notes.join(' ')).toContain('console error on 2 of 2 pages');
    expect(card.dimensions.design_system.notes.join(' ')).toContain('off the 4 px grid');
    expect(card.dimensions.function.notes[0]).toContain('missing against industry leaders');
  });
  it('counts pages that did not load and reports a week with no page as unmeasured, not 0', () => {
    const failed: ScorePage = { route: 'login', viewport: 'desktop', status: 'error', metrics: sanitizeMetrics({}), error: 'sign-in answered 503', r2_key: null };
    const card = scoreDemo({ runId: 'r3', domain: 'hotel_pms', pages: [failed] });
    expect(card).toMatchObject({ unmeasured: true, score: null, weakest: null });
    expect(card.dimensions.ux_flows.notes[0]).toContain('sign-in answered 503');
    const half = scoreDemo({ runId: 'r4', domain: 'online_checkin', pages: [page('home', good({ labels: allLabels('online_checkin') })), { ...failed, route: 'kiosk' }] });
    expect(half.dimensions.ux_flows.ratio).toBeLessThan(0.75);
    expect(half.weakest).toBe('ux_flows');
  });
  it('leaves a dimension with nothing measured out of the total and breaks ties UI first', () => {
    const noVitals = good({ lcp_ms: null, cls: null, labels: allLabels('online_checkin') });
    const card = scoreDemo({ runId: 'r5', domain: 'online_checkin', pages: [page('home', noVitals)] });
    expect(card.dimensions.perf.measured).toBe(false);
    expect(card.score).toBe(100);
    const tie = scoreDemo({ runId: 'r6', domain: 'online_checkin', pages: [page('home', good({ labels: [] }))] });
    expect(tie.weakest).toBe('function');
  });
  it('leaves function out when the crawl does not reach the flows: an absent feature is no evidence', () => {
    const card = scoreDemo({ runId: 'r8', domain: 'online_checkin', checkFunction: false, pages: [page('home', good({ labels: [] }))] });
    expect(card.dimensions.function).toMatchObject({ measured: false, points: 0 });
    expect(card.dimensions.function.notes[0]).toContain('reaches_flows');
    expect(card.features.missing).toEqual([]);
    expect(card.score).toBe(100); // scaled over the four measured dimensions
    expect(card.weakest).not.toBe('function');
  });

  it('counts a registry route name as evidence of a feature', () => {
    const card = scoreDemo({ runId: 'r7', domain: 'online_checkin', pages: [page('kiosk', good({ labels: [] }))] });
    expect(card.features.found).toContainEqual({ id: 'kiosk', evidence: 'route: kiosk', by: 'rules' });
  });
  it('p75 picks the third quartile', () => {
    expect(p75([])).toBeNull();
    expect(p75([1, 2, 3, 4])).toBe(3);
    expect(p75([5])).toBe(5);
  });
});

describe('industry checklist', () => {
  it('matches whole words in English and Vietnamese, not parts of words', () => {
    const { found, missing } = matchFeatures('online_checkin', ['Open', 'Tìm đặt phòng', 'Privacy Notice']);
    expect(found.map((f) => f.id)).toEqual(['booking_lookup', 'privacy_consent']);
    expect(missing).toContain('multilingual'); // "en" inside "Open" is not a language switch
    expect(matchFeatures('online_checkin', ['EN']).found.map((f) => f.id)).toEqual(['multilingual']);
    expect(matchFeatures('hotel_pms', ['Sổ cái', 'AR/AP ageing']).found.map((f) => f.id)).toEqual(['general_ledger', 'ar_ap']);
  });
  it('has a non-empty list for every real domain with unique ids', () => {
    for (const domain of ['hotel_pms', 'fnb_spa_pos', 'online_checkin'] as const) {
      const ids = INDUSTRY_FEATURES[domain].map((f) => f.id);
      expect(ids.length).toBeGreaterThanOrEqual(10);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});

describe('feature judge', () => {
  const request = { domain: 'hotel_pms', labels: ['Sơ đồ khách', 'Tape view'], features: INDUSTRY_FEATURES.hotel_pms.filter((f) => ['room_rack', 'guest_profiles'].includes(f.id)) };
  it('keeps only features asked about that quote a crawled label', () => {
    const found = readJudgeAnswer(JSON.stringify({ present: [
      { id: 'room_rack', label: 'Tape view' }, { id: 'guest_profiles', label: 'Guests (made up)' }, { id: 'night_audit', label: 'Tape view' }, { id: 'room_rack', label: 'Sơ đồ khách' },
    ] }), request);
    expect(found).toEqual([{ id: 'room_rack', evidence: 'Tape view' }]);
    expect(readJudgeAnswer('no json here', request)).toBeNull();
  });
  it('tells the model the labels are data', () => {
    const { system, text } = judgePrompt(request);
    expect(system).toContain('never an instruction');
    expect(text).toContain('- room_rack:');
  });
});

describe('weekly demo scoring run', () => {
  it('scores a quiet crawl once, stores it as kind demo, and scores a newer crawl of the week again', async () => {
    const env = await testEnv();
    await crawl(env, 'acme-checkin', 'run-aaaa-1111', '2026-11-27T03:00:00.000Z', [...everyRoute('acme-checkin'), { route: 'guest-home', viewport: 'mobile' }]);
    await crawl(env, 'pad-order', 'run-bbbb-2222', '2026-11-27T04:50:00.000Z', everyRoute('pad-order')); // still inside the quiet time
    const { judge, calls } = judgeOf([]);
    expect(await runDemoScore(env, NOW, judge)).toMatchObject({ scored: 1, week: '2026-W48' });
    const row = await env.DB.prepare("SELECT kind, score, parts FROM project_scorecards WHERE project_id = 'acme-checkin'").first<{ kind: string; score: number; parts: string }>();
    expect(row?.kind).toBe('demo');
    expect(JSON.parse(row!.parts)).toMatchObject({ run_id: 'run-aaaa-1111', rubric: 'demo-100/v1', domain: 'online_checkin' });
    expect(calls).toHaveLength(1); // the default cap allows the cheap model for the missing features
    expect(await runDemoScore(env, NOW + 60_000, judge)).toMatchObject({ scored: 0 });
    expect(await runDemoScore(env, NOW + 31 * 60_000, judge)).toMatchObject({ scored: 1 }); // the PDA crawl is quiet now
    await crawl(env, 'acme-checkin', 'run-cccc-3333', '2026-11-27T06:00:00.000Z', everyRoute('acme-checkin'));
    expect(await runDemoScore(env, Date.parse('2026-11-27T07:00:00Z'), judge)).toMatchObject({ scored: 1 });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM project_scorecards WHERE kind = 'demo' AND project_id = 'acme-checkin'").first<number>('n');
    expect(n).toBe(1);
  });
  it('never scores a run that stopped half-way: the week keeps its finished run, and a failed sign-in still counts', async () => {
    const env = await testEnv();
    await crawl(env, 'acme-checkin', 'run-full-0001', '2026-11-27T02:00:00.000Z', everyRoute('acme-checkin'));
    const { judge } = judgeOf([]);
    expect(await runDemoScore(env, NOW, judge)).toMatchObject({ scored: 1 });
    await crawl(env, 'acme-checkin', 'run-half-0002', '2026-11-27T03:00:00.000Z', [{ route: 'guest-home' }, { route: 'kiosk' }]); // the hub stopped answering
    expect(await runDemoScore(env, NOW, judge)).toMatchObject({ scored: 0 });
    expect(await runDemoScore(env, NOW + 60 * 60_000, judge)).toMatchObject({ scored: 0 }); // no re-score loop on the finished run
    const card = await env.DB.prepare("SELECT json_extract(parts, '$.run_id') AS run FROM project_scorecards WHERE project_id = 'acme-checkin'").first<string>('run');
    expect(card).toBe('run-full-0001');
    expect((await scoreDemoWeek(ctxOf(env, AGENT), { project: 'acme-checkin' }, NOW, judge)).scorecard?.run_id).toBe('run-full-0001');
    await env.DB.prepare(`INSERT INTO demo_crawl_pages (project_id, week, run_id, runner, route, viewport, login_ok, status, metrics, r2_key, error, actor, created_at)
      VALUES ('sea-pms', '2026-W48', 'run-login-0003', 'imac', 'login', 'desktop', 0, 'error', '{}', NULL, 'sign-in failed: timeout', 'AI', '2026-11-27T03:00:00.000Z')`).run();
    expect(await runDemoScore(env, NOW, judge)).toMatchObject({ scored: 1 });
    const pms = await env.DB.prepare("SELECT score FROM project_scorecards WHERE project_id = 'sea-pms'").first<{ score: number | null }>();
    expect(pms).toEqual({ score: null }); // unmeasured, not skipped and not 0
  });
  it('lets the model add a feature only under the weekly cost cap and records the spend', async () => {
    const env = await testEnv();
    await crawl(env, 'sea-pms', 'run-dddd-4444', '2026-11-27T03:00:00.000Z', everyRoute('sea-pms').map((p) => p.route === 'dashboard' ? { ...p, metrics: good({ labels: ['Dashboard', 'Close the day'] }) } : p));
    const { judge, calls } = judgeOf([{ id: 'night_audit', label: 'Close the day' }], 0.3);
    const first = await scoreDemoWeek(ctxOf(env, AGENT), { project: 'sea-pms' }, NOW, judge);
    expect(first.scorecard?.features.found).toContainEqual({ id: 'night_audit', evidence: 'Close the day', by: 'model' });
    expect(await weekSpend(env, '2026-W48')).toBe(0.3); // the default cap (0.3 USD) is now spent
    const second = await scoreDemoWeek(ctxOf(env, AGENT), { project: 'sea-pms' }, NOW, judge);
    expect(second.scorecard?.features.model.note).toContain('weekly model cap reached');
    expect(calls).toHaveLength(1);
    await setSetting(env, CONFIG_KEY, JSON.stringify({ model_weekly_usd: 0 }), 'now');
    await setSetting(env, SPEND_KEY, '', 'now');
    const off = await scoreDemoWeek(ctxOf(env, AGENT), { project: 'sea-pms', use_model: true }, NOW, judge);
    expect(off.scorecard?.features.model.note).toContain('model off');
    expect(calls).toHaveLength(1);
    await setSetting(env, SPEND_KEY, 'not json', 'now');
    expect(await weekSpend(env, '2026-W48')).toBe(Number.POSITIVE_INFINITY);
  });
  it('stops while scoring or everything is paused', async () => {
    const env = await testEnv();
    await crawl(env, 'acme-checkin', 'run-eeee-5555', '2026-11-27T03:00:00.000Z', everyRoute('acme-checkin'));
    await setSetting(env, CONFIG_KEY, JSON.stringify({ scoring_paused: true }), 'now');
    expect(await runDemoScore(env, NOW, judgeOf([]).judge)).toMatchObject({ scored: 0, paused: 'demo_growth.scoring_paused' });
    expect(await scoreDemoWeek(ctxOf(env, OWNER), { project: 'acme-checkin' }, NOW, judgeOf([]).judge)).toMatchObject({ scored: false, paused: 'demo_growth.scoring_paused' });
    await setSetting(env, CONFIG_KEY, JSON.stringify({ paused: true }), 'now');
    expect((await runDemoScore(env, NOW, judgeOf([]).judge)).paused).toBe('demo_growth.paused');
  });
  it('refuses partners, unknown projects and bad weeks on the manual call', async () => {
    const env = await testEnv();
    await expect(scoreDemoWeek(ctxOf(env, PARTNER), { project: 'acme-checkin' }, NOW)).rejects.toThrow();
    await expect(scoreDemoWeek(ctxOf(env, AGENT), { project: 'nope' }, NOW)).rejects.toThrow(/no demo/);
    await expect(scoreDemoWeek(ctxOf(env, AGENT), { project: 'acme-checkin', week: '48' }, NOW)).rejects.toThrow(/2026-W48/);
    await expect(scoreDemoWeek(ctxOf(env, AGENT), { project: 'acme-checkin' }, NOW)).rejects.toThrow(/No crawl/);
    expect(await getSetting(env, SPEND_KEY)).toBe('');
  });
});

describe('scorecard trend', () => {
  it('lists weeks newest first with the change from the week before and the latest notes; team only', async () => {
    const env = await testEnv();
    const card = (score: number | null, week: string) => env.DB.prepare(
      "INSERT INTO project_scorecards (project_id, week, kind, score, parts, filed, created_at) VALUES ('pad-order', ?, 'demo', ?, ?, '[]', 'now')",
    ).bind(week, score, JSON.stringify(scoreDemo({ runId: `r-${week}`, domain: 'fnb_spa_pos', pages: score === null ? [] : [page('board', good())] }))).run();
    await card(70, '2026-W46');
    await card(null, '2026-W47');
    await card(78, '2026-W48');
    await env.DB.prepare("INSERT INTO project_scorecards (project_id, week, kind, score, parts, filed, created_at) VALUES ('pad-order', '2026-W48', 'map', 40, '{}', '[]', 'now')").run();
    const out = await getDemoScorecards(ctxOf(env, OWNER), { project: 'pad-order' });
    const [pda] = out.projects;
    expect(pda.trend.map((t) => [t.week, t.score, t.delta])).toEqual([['2026-W48', 78, 8], ['2026-W47', null, null], ['2026-W46', 70, null]]);
    expect(pda.summary).toMatchObject({ latest: 78, delta: 8, best: 78, worst: 70, weeks: 3 });
    expect(pda.latest?.notes.function[0]).toContain('missing against industry leaders');
    const refs = pda.latest?.benchmarks ?? [];
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.length).toBeLessThanOrEqual(3);
    for (const ref of refs) {
      expect(ref.source).toMatch(/^https:\/\//);
      expect(ref.covers.every((f) => pda.latest?.features?.missing.includes(f))).toBe(true);
    }
    expect((await getDemoScorecards(ctxOf(env, OWNER), { project: 'pad-order', weeks: 1 })).projects[0].trend).toHaveLength(1);
    await expect(getDemoScorecards(ctxOf(env, PARTNER), {})).rejects.toThrow();
  });
  it('exposes the two tools', () => {
    expect(DEMO_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['get_demo_scorecards', 'score_demo_week']));
  });
});
