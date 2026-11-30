import type { Ctx } from '../services/context';
import { DEMO_VIEWPORTS, DOMAINS, MAX_ROUTES, PRIVACY_MODES } from '../services/demoCrawl';
import { listDemoCrawls, recordDemoCrawl } from '../services/demoCrawlStore';
import { getDemoRegistry, setProjectDemo } from '../services/demoRegistry';
import { getGrowthConfig, setGrowthConfig } from '../services/demoGrowthConfig';
import { getDemoScorecards, scoreDemoWeek } from '../services/demoScoreRun';
import { MAX_WEEKS as AI_GROWTH_MAX_WEEKS, aiGrowth } from '../services/aiGrowth';
import { fileDemoUpgrades } from '../services/demoUpgrade';
import { HUB_SHARE_TARGET_PCT, ZERO_TOUCH_MAX_DAYS, ZERO_TOUCH_TARGET_PCT, zeroTouchDaily } from '../services/zeroTouch';

/**
 * Demo crawl tools (RT-1407 slice 1, ADR 0152), merged into TOOLS in tools.ts. The runner (scripts/demo-crawl/run.mjs)
 * reads the registry and posts one record per route; set_project_demo is denied to a cloud pass (cloud.ts DENIED), so
 * only the owner or the iMac change where the crawler signs in.
 */

type Args = Record<string, unknown>;
interface DemoTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

const project = { type: 'string', description: 'Project id from list_projects.' };

export const DEMO_TOOLS: DemoTool[] = [
  {
    name: 'get_demo_registry',
    description:
      'Demo registry (RT-1407): per project the demo the weekly crawler visits: base_url, industry domain, privacy mode, sign-in ' +
      'steps naming kit keys of a TEST account (names only, never values), the write paths allowed for the sign-in, routes, extra ' +
      'mask selectors. Always read-only. Without project: every entry. Team only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project } },
    run: (ctx, args) => getDemoRegistry(ctx, args),
  },
  {
    name: 'set_project_demo',
    description:
      'Create or replace a project demo entry (owner or iMac; refused to a cloud pass). spec: {base_url (https origin), domain (' +
      DOMAINS.join('|') + '), privacy (' + PRIVACY_MODES.join('|') + '; redact_text when the demo holds a copy of real data), login: ' +
      'steps [{goto:path} | {fill:selector,key:KIT_NAME} | {totp:selector,key:KIT_NAME} | {keypad:KIT_NAME} | {click:selector,optional?} | ' +
      '{wait_away:path} | {wait_for:selector}], post_allow: sign-in paths a non-GET may reach, routes: [{name,path}] (1-' + MAX_ROUTES +
      '), mask: extra selectors to cover, note, reaches_flows (default true; false when the routes reach only entry pages, so ' +
      'the function dimension is not scored and no missing feature is filed)}. Only kit key NAMES of a test account; never a customer site account.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project', 'spec'],
      properties: { project, spec: { type: 'object' }, enabled: { type: 'boolean', description: 'false pauses the crawl of this demo.' } },
    },
    run: (ctx, args) => setProjectDemo(ctx, args),
  },
  {
    name: 'record_demo_crawl',
    description:
      'Record one route of a demo crawl (posted by scripts/demo-crawl/run.mjs): run_id (one per crawl), runner, route (a registry ' +
      'route name, or "login" when the sign-in failed), login_ok, shots: up to 2 [{viewport: ' + Object.keys(DEMO_VIEWPORTS).join('|') +
      ', png_base64 (masked picture, at most 3 MB), metrics {lcp_ms, cls, inp_ms, axe {critical, serious, moderate, minor, rules}, ' +
      'console_errors, console_signatures, blocked_writes, tokens {...}, ux {...}, labels}, error}]. The hub keeps bounded numbers ' +
      'and UI labels only, stores the pictures in R2 and files the row under its own ISO week. Owner/agent only.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project', 'run_id', 'route', 'shots'],
      properties: {
        project, run_id: { type: 'string' }, runner: { type: 'string' }, route: { type: 'string' }, login_ok: { type: 'boolean' },
        shots: { type: 'array', maxItems: 2, items: { type: 'object' } },
      },
    },
    run: (ctx, args) => recordDemoCrawl(ctx, args),
  },
  {
    name: 'list_demo_crawls',
    description:
      'The latest demo crawl of each project (or one project, or one ISO week "2026-W48"): per route and viewport the status, ' +
      'LCP/CLS/INP, axe counts, console errors, design-token and UX measurements and UI labels. No images. Team only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project, week: { type: 'string' } } },
    run: (ctx, args) => listDemoCrawls(ctx, args),
  },
  {
    name: 'get_demo_growth_config',
    description:
      'Knobs of the demo growth loop (RT-1407, ADR 0152; setting demo_growth): pause switches (paused, crawl_paused, scoring_paused, ' +
      'filing_paused), rts_per_project_week (0-1), max_open (0-8), file_below (score), weak_share, model_weekly_usd (cost cap of the ' +
      'weekly scoring model calls, 0 = none), benchmark_review_days, score_after_minutes (quiet time before a crawl is scored); with defaults, ranges and what is paused now and why. Team only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: (ctx) => getGrowthConfig(ctx),
  },
  {
    name: 'set_demo_growth_config',
    description:
      'Change demo growth knobs (owner or agent): config {field: value}; fields left out keep their value, null restores the default. ' +
      'Values outside the ranges (ADR 0140 bounds) are refused. Pause everything with {"paused": true}.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['config'], properties: { config: { type: 'object' } } },
    run: (ctx, args) => setGrowthConfig(ctx, args),
  },
  {
    name: 'get_demo_scorecards',
    description:
      'Weekly demo scores (RT-1407 rubric 100: design_system 25, ux_flows 20, function 25 vs the industry checklist, a11y 15, ' +
      'perf 15) per project, newest week first, with the change from the week before, the weakest dimension, the requests ' +
      'filed, and for the latest week the notes per dimension, the industry features found and missing, and the industry ' +
      'leaders (with source) that offer the missing ones. weeks: 1-52 ' +
      '(default 12). Team only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project, weeks: { type: 'integer', minimum: 1, maximum: 52 } } },
    run: (ctx, args) => getDemoScorecards(ctx, args),
  },
  {
    name: 'score_demo_week',
    description:
      'Score one project demo crawl now (owner or agent) instead of waiting for the cron: week (default this Vietnam ISO week), ' +
      'use_model (default true; the cheap model checks only the checklist features the rules missed, under ' +
      'demo_growth.model_weekly_usd). Replaces that week scorecard. Refused while scoring is paused.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project'],
      properties: { project, week: { type: 'string' }, use_model: { type: 'boolean' } },
    },
    run: (ctx, args) => scoreDemoWeek(ctx, args),
  },
  {
    name: 'get_ai_growth',
    description:
      'Weekly AI-growth metrics (RT-1407): per Vietnam ISO week, newest first, the requests finished and how many the AI finished ' +
      '(last delivery by an AI session), first-pass acceptance (AI-finished, never reopened or sent back), AI cost per finished ' +
      'request (work-log VND; hub-wide also model USD), recurring defects (a bug repeating an earlier closed bug of the project, ' +
      'window and similarity in demo_growth) and escaped defects (reopened by a person after delivery), with the change from ' +
      'the week before. project optional (default all); weeks 1-' + AI_GROWTH_MAX_WEEKS + ' (default 8). Also zero_touch (RT-1598): ' +
      'per Vietnam day (GMT+7), newest first, the requests accepted that day and how many no person touched after filing (an ' +
      'event by a person other than the creation, up to the close), against the ' + ZERO_TOUCH_TARGET_PCT + '% target, split by ' +
      'worker from the last deliverer (imac, cloud, hub; person; none), with the touched ones, and the hub share (RT-1621): ' +
      'hub_closed, hub_share_pct = requests the hub AI delivered last over the requests accepted that day, hub_share_met against ' +
      HUB_SHARE_TARGET_PCT + '%; zero_touch_days 1-' +
      ZERO_TOUCH_MAX_DAYS + ' (default 7). Team only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        project, weeks: { type: 'integer', minimum: 1, maximum: AI_GROWTH_MAX_WEEKS },
        zero_touch_days: { type: 'integer', minimum: 1, maximum: ZERO_TOUCH_MAX_DAYS },
      },
    },
    run: async (ctx, args) => {
      const project = typeof args.project === 'string' ? args.project : undefined;
      const [growth, zeroTouch] = await Promise.all([
        aiGrowth(ctx, { project, weeks: Number(args.weeks) || undefined }),
        zeroTouchDaily(ctx, { project, days: Number(args.zero_touch_days) || undefined }),
      ]);
      return { ...growth, zero_touch: zeroTouch };
    },
  },
  {
    name: 'file_demo_upgrades',
    description:
      'File the weekly demo upgrade requests now (owner or agent) instead of waiting for the cron: for each scored demo of this ' +
      'Vietnam ISO week under demo_growth.file_below, one approved request for the weakest dimension (UI/UX first) with the ' +
      'crawl pictures, the notes and industry leaders with source. Same bounds as the cron: rts_per_project_week, max_open, ' +
      'one open per project, duplicates refused, filing pause. project optional (default all). Returns filed and skipped with reasons.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project } },
    run: (ctx, args) => fileDemoUpgrades(ctx, args),
  },
];
