import { forbidden, invalid, type Env } from '../env';
import { hubFeatureJudge, type FeatureJudge } from '../ai/featureJudge';
import { benchmarksFor } from '../platform/industryBenchmarks';
import type { Ctx } from './context';
import { latestCrawl, type CrawlPage } from './demoCrawlStore';
import { growthPause, readGrowthConfig } from './demoGrowthConfig';
import { listDemos, type DemoEntry } from './demoRegistry';
import { DIMENSIONS, crawlLabels, scoreDemo, type DemoScorecard, type Dimension, type ScorePage } from './demoScore';
import { featureOf, type IndustryFeature } from './industryChecklist';
import { getSetting, setSetting } from './settings';
import { vietnamWeek } from './uiReview';

/**
 * Weekly demo scoring (RT-1407 slice 2, ADR 0152). The cron job reads each enabled demo's latest crawl of the Vietnam ISO
 * week once it has been quiet for score_after_minutes, scores it with the rubric 100 (demoScore.ts) and keeps one
 * scorecard per project and week (project_scorecards kind 'demo'); a newer finished crawl in the same week is scored again (a run that stopped half-way never is). The cheap
 * model is called only here, for checklist features the rules missed, and only while the week's spend (setting
 * demo_score_spend) is under demo_growth.model_weekly_usd. The scoring pause and the autonomy pause stop it.
 */

export const SPEND_KEY = 'demo_score_spend';
const WEEK_RE = /^\d{4}-W\d{2}$/;

/** Model spend of the demo scoring in a week; an unreadable value counts as the cap reached (never spend blind). */
export async function weekSpend(env: Env, week: string): Promise<number> {
  const raw = await getSetting(env, SPEND_KEY);
  if (!raw) return 0;
  try {
    const value = JSON.parse(raw) as { week?: unknown; usd?: unknown };
    return value.week === week && typeof value.usd === 'number' && Number.isFinite(value.usd) ? value.usd : 0;
  } catch (error) {
    console.error(JSON.stringify({ event: 'demo_score_spend_unreadable', error: String(error) }));
    return Number.POSITIVE_INFINITY;
  }
}

const toScorePage = (p: CrawlPage): ScorePage => ({ route: p.route, viewport: p.viewport, status: p.status, metrics: p.metrics, error: p.error, r2_key: p.r2_key });

/** Score one crawl; the model refines the function dimension when it is allowed and under the weekly cap. */
export async function scoreCrawl(env: Env, demo: DemoEntry, pages: CrawlPage[], options: { judge: FeatureJudge; useModel: boolean; capUsd: number; now: number }): Promise<DemoScorecard> {
  const scorePages = pages.map(toScorePage);
  const runId = pages[0]?.run_id ?? '';
  const score = (extra: Pick<Parameters<typeof scoreDemo>[0], 'modelFound' | 'model'> = {}) =>
    scoreDemo({ runId, domain: demo.spec.domain, pages: scorePages, checkFunction: demo.spec.reaches_flows, ...extra });
  const rules = score();
  const missing = rules.features.missing.map((id) => featureOf(demo.spec.domain, id)).filter((f): f is IndustryFeature => f !== undefined);
  if (rules.unmeasured || missing.length === 0) return rules;
  if (!options.useModel) return score({ model: { used: false, cost_usd: 0, note: 'model not asked' } });
  if (options.capUsd <= 0) return score({ model: { used: false, cost_usd: 0, note: 'model off (demo_growth.model_weekly_usd = 0)' } });
  const spendWeek = vietnamWeek(options.now).week;
  const spent = await weekSpend(env, spendWeek);
  if (spent >= options.capUsd) {
    const note = `weekly model cap reached (${Number.isFinite(spent) ? spent.toFixed(3) : 'unreadable'} of ${options.capUsd} USD)`;
    return score({ model: { used: false, cost_usd: 0, note } });
  }
  const outcome = await options.judge({ domain: demo.spec.domain, labels: crawlLabels(scorePages), features: missing });
  if (outcome.costUsd > 0) {
    await setSetting(env, SPEND_KEY, JSON.stringify({ week: spendWeek, usd: Math.round((spent + outcome.costUsd) * 1e6) / 1e6 }), new Date(options.now).toISOString());
  }
  const model = outcome.ok
    ? { used: true, cost_usd: outcome.costUsd, note: `${outcome.model}: ${outcome.found.length} more feature(s) proved by a label` }
    : { used: outcome.costUsd > 0, cost_usd: outcome.costUsd, note: `model ${outcome.reason}: ${outcome.detail.slice(0, 120)}` };
  return score({ modelFound: outcome.ok ? outcome.found : [], model });
}

async function store(env: Env, project: string, week: string, card: DemoScorecard, at: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO project_scorecards (project_id, week, kind, score, parts, filed, created_at) VALUES (?, ?, 'demo', ?, ?, '[]', ?)
     ON CONFLICT (project_id, week, kind) DO UPDATE SET score = excluded.score, parts = excluded.parts, created_at = excluded.created_at`,
  ).bind(project, week, card.score, JSON.stringify(card), at).run();
}

/** Cron: score every demo whose latest finished crawl this week is quiet and not scored yet. Two queries when there is nothing to do. */
export async function runDemoScore(env: Env, now: number, judge: FeatureJudge = hubFeatureJudge(env)): Promise<{ scored: number; week: string; paused?: string }> {
  const { week } = vietnamWeek(now);
  const read = await readGrowthConfig(env);
  const pause = await growthPause(env, 'scoring', read);
  if (pause.paused) return { scored: 0, week, paused: pause.reason };
  const { results: runs } = await env.DB.prepare(
    'SELECT project_id, run_id, MAX(id) AS last_id, MAX(created_at) AS last_at FROM demo_crawl_pages WHERE week = ? GROUP BY project_id, run_id',
  ).bind(week).all<{ project_id: string; run_id: string; last_id: number; last_at: string }>();
  if (runs.length === 0) return { scored: 0, week };
  const latest = new Map<string, { run_id: string; last_id: number; last_at: string }>();
  for (const run of runs) if ((latest.get(run.project_id)?.last_id ?? -1) < run.last_id) latest.set(run.project_id, run);
  const { results: cards } = await env.DB.prepare(
    "SELECT project_id, json_extract(parts, '$.run_id') AS run_id FROM project_scorecards WHERE week = ? AND kind = 'demo'",
  ).bind(week).all<{ project_id: string; run_id: string | null }>();
  const scoredRun = new Map(cards.map((c) => [c.project_id, c.run_id]));
  const quietMs = read.config.score_after_minutes * 60_000;
  const due = [...latest.entries()].filter(([project, run]) => scoredRun.get(project) !== run.run_id && now - Date.parse(run.last_at) >= quietMs);
  if (due.length === 0) return { scored: 0, week };
  const demos = new Map((await listDemos({ env })).demos.filter((d) => d.enabled).map((d) => [d.project, d]));
  const at = new Date(now).toISOString();
  let scored = 0;
  for (const [project] of due) {
    const demo = demos.get(project);
    if (!demo) continue;
    const pages = await latestCrawl({ env }, project, week, demo.spec.routes.map((r) => r.name));
    if (pages.length === 0 || pages[0]?.run_id === scoredRun.get(project)) continue; // nothing finished, or the finished run is scored
    const card = await scoreCrawl(env, demo, pages, { judge, useModel: true, capUsd: read.config.model_weekly_usd, now });
    await store(env, project, week, card, at);
    scored += 1;
    console.info(JSON.stringify({ event: 'demo_scored', project, week, run: card.run_id.slice(0, 12), score: card.score, weakest: card.weakest, model: card.features.model.note }));
  }
  return { scored, week };
}

/** Manual: score one project's crawl of a week now (owner or agent), even before the quiet time; the pauses still apply. */
export async function scoreDemoWeek(ctx: Ctx, input: Record<string, unknown>, now = Date.now(), judge?: FeatureJudge) {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const project = typeof input.project === 'string' ? input.project.trim() : '';
  const week = typeof input.week === 'string' && input.week.trim() !== '' ? input.week.trim() : vietnamWeek(now).week;
  if (!WEEK_RE.test(week)) throw invalid('week must look like 2026-W48.');
  const [demo] = (await listDemos(ctx, project)).demos;
  if (!demo) throw invalid(`Project ${project || '(none)'} has no demo in the registry.`);
  const read = await readGrowthConfig(ctx.env);
  const pause = await growthPause(ctx.env, 'scoring', read);
  if (pause.paused) return { scored: false, project, week, paused: pause.reason };
  const pages = await latestCrawl(ctx, project, week, demo.spec.routes.map((r) => r.name));
  if (pages.length === 0) throw invalid(`No crawl of ${project} in ${week} that finished: run scripts/demo-crawl/run.mjs first (a run that stopped half-way is not scored).`);
  const card = await scoreCrawl(ctx.env, demo, pages, { judge: judge ?? hubFeatureJudge(ctx.env), useModel: input.use_model !== false, capUsd: read.config.model_weekly_usd, now });
  await store(ctx.env, project, week, card, new Date(now).toISOString());
  console.info(JSON.stringify({ event: 'demo_scored', project, week, run: card.run_id.slice(0, 12), score: card.score, weakest: card.weakest, by: ctx.actor.id }));
  return { scored: true, project, week, scorecard: card };
}

interface CardRow { project_id: string; week: string; score: number | null; parts: string; filed: string; created_at: string }

function parse<T>(text: string, fallback: T, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'demo_scorecard_unreadable', what, error: String(error) }));
    return fallback;
  }
}

/** Read: the weekly demo scores of each project (newest first) with the change from the week before and the latest notes. */
export async function getDemoScorecards(ctx: Ctx, input: Record<string, unknown>) {
  if (ctx.actor.kind === 'partner' || ctx.actor.kind === 'viewer') throw forbidden();
  const project = typeof input.project === 'string' && input.project.trim() !== '' ? input.project.trim() : undefined;
  const weeks = Number.isInteger(input.weeks) ? Math.min(Math.max(input.weeks as number, 1), 52) : 12;
  const stmt = ctx.env.DB.prepare(
    "SELECT project_id, week, score, parts, filed, created_at FROM project_scorecards WHERE kind = 'demo'" + (project ? ' AND project_id = ?' : '') + ' ORDER BY project_id, week DESC',
  );
  const { results } = await (project ? stmt.bind(project) : stmt).all<CardRow>();
  const byProject = new Map<string, CardRow[]>();
  for (const row of results) {
    const list = byProject.get(row.project_id) ?? [];
    if (list.length < weeks + 1) list.push(row);
    byProject.set(row.project_id, list);
  }
  const projects = [...byProject.entries()].map(([id, rows]) => {
    const cards = rows.map((row) => ({ row, card: parse<Partial<DemoScorecard>>(row.parts, {}, `${id} ${row.week}`) }));
    const trend = cards.slice(0, weeks).map(({ row, card }, i) => {
      const before = cards.slice(i + 1).find((c) => c.row.score !== null);
      const dims = card.dimensions ?? ({} as DemoScorecard['dimensions']);
      return {
        week: row.week, score: row.score, delta: row.score !== null && before ? row.score - (before.row.score as number) : null,
        unmeasured: card.unmeasured === true, weakest: card.weakest ?? null, pages: card.pages ?? 0, pages_ok: card.pages_ok ?? 0,
        dimensions: Object.fromEntries((Object.keys(DIMENSIONS) as Dimension[]).map((d) => [d, dims[d]?.measured ? dims[d].points : null])),
        model: card.features?.model ?? null, filed: parse<string[]>(row.filed, [], `${id} ${row.week} filed`), scored_at: row.created_at,
      };
    });
    const head = cards[0];
    const latest = head?.card;
    const measured = trend.filter((t) => t.score !== null).map((t) => t.score as number);
    return {
      project: id, trend,
      summary: { latest: trend[0]?.score ?? null, delta: trend[0]?.delta ?? null, best: measured.length ? Math.max(...measured) : null, worst: measured.length ? Math.min(...measured) : null, weeks: trend.length },
      latest: head && latest && {
        week: head.row.week, run_id: latest.run_id, rubric: latest.rubric, domain: latest.domain,
        notes: Object.fromEntries((Object.keys(DIMENSIONS) as Dimension[]).map((d) => [d, latest.dimensions?.[d]?.notes ?? []])),
        features: latest.features,
        // Leaders that offer the features this demo lacks (slice 3): the reference an upgrade request quotes.
        benchmarks: latest.domain ? benchmarksFor(latest.domain, latest.features?.missing ?? [], 3) : [],
      },
    };
  });
  return { rubric: { dimensions: DIMENSIONS }, projects };
}
