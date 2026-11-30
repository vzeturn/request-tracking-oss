import type { Domain, PageMetrics } from './demoCrawl';
import { INDUSTRY_FEATURES, matchFeatures } from './industryChecklist';

/**
 * Demo rubric 100 (RT-1407 slice 2, ADR 0152): one weekly score of a demo from its latest crawl, by rules only (the model
 * may add industry features it can prove from a label, see featureJudge.ts). Five dimensions:
 *   design_system 25  tokens in use, font families, type scale, colour palette, radii, spacing on the 4 px grid
 *   ux_flows      20  routes that load, console errors, small tap targets, tiny text, sideways overflow, h1 + main landmark
 *   function      25  share of the industry checklist the labels show (industryChecklist.ts)
 *   a11y          15  axe-core critical / serious / moderate / minor per page
 *   perf          15  LCP p75 (9) and CLS p75 (6) against the Core Web Vitals thresholds
 * A dimension with nothing measured is left out and the total is scaled over the rest; with no page loaded at all the
 * week is "unmeasured" (the demo did not answer), never a score. Bounds are the published standards, so they are part
 * of the versioned rubric, not runtime knobs; the knobs that steer filing live in the demo_growth setting.
 */

export const RUBRIC_VERSION = 'demo-100/v1';
export const DIMENSIONS = { design_system: 25, ux_flows: 20, function: 25, a11y: 15, perf: 15 } as const;
export type Dimension = keyof typeof DIMENSIONS;
/** Start of the function note that lists the missing features (the filed request names them in Vietnamese instead). */
export const MISSING_NOTE = 'missing against industry leaders: ';
const NOT_REACHED = 'not measured: the registry says the crawl reaches entry pages only (reaches_flows = false), so a feature it does not see may still exist';

/** UI/UX dimensions are filed before function (the brief: UI/UX first). */
export const UI_FIRST: Dimension[] = ['ux_flows', 'design_system', 'a11y', 'perf', 'function'];

export interface ScorePage { route: string; viewport: string; status: 'ok' | 'error'; metrics: PageMetrics; error: string | null; r2_key: string | null }
export interface DimensionScore { points: number; max: number; ratio: number; measured: boolean; notes: string[] }
export interface DemoScorecard {
  rubric: string; run_id: string; domain: Domain; pages: number; pages_ok: number; unmeasured: boolean; score: number | null;
  dimensions: Record<Dimension, DimensionScore>; weakest: Dimension | null;
  features: { found: Array<{ id: string; evidence: string; by: 'rules' | 'model' }>; missing: string[]; model: { used: boolean; cost_usd: number; note: string } };
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const round1 = (value: number) => Math.round(value * 10) / 10;
const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const where = (p: ScorePage) => `${p.route} (${p.viewport})`;
export function p75(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.75) - 1] ?? null;
}
/** Worst pages first, at most `limit` notes. */
function worst(pages: ScorePage[], badness: (p: ScorePage) => number, say: (p: ScorePage) => string, limit = 3): string[] {
  return pages.map((p) => ({ p, bad: badness(p) })).filter((x) => x.bad > 0).sort((a, b) => b.bad - a.bad).slice(0, limit).map((x) => say(x.p));
}
function dimension(name: Dimension, share: number | null, notes: string[]): DimensionScore {
  const max = DIMENSIONS[name];
  if (share === null) return { points: 0, max, ratio: 0, measured: false, notes };
  const points = round1(clamp(share) * max);
  return { points, max, ratio: Math.round((points / max) * 1000) / 1000, measured: true, notes: notes.slice(0, 5) };
}

function designSystem(pages: ScorePage[]): DimensionScore {
  const withTokens = pages.filter((p) => p.metrics.tokens);
  if (withTokens.length === 0) return dimension('design_system', null, []);
  const parts = (p: ScorePage) => {
    const t = p.metrics.tokens!;
    const excessColours = Math.max(0, t.text_colors - 8) + Math.max(0, t.bg_colors - 12);
    return {
      tokens: clamp(t.css_vars / 30) * 4,
      fonts: (t.font_families <= 2 ? 1 : t.font_families === 3 ? 0.6 : t.font_families === 4 ? 0.3 : 0) * 4,
      scale: clamp(1 - Math.max(0, t.font_sizes - 7) * 0.15) * 4,
      colours: clamp(1 - excessColours * 0.08) * 5,
      radii: clamp(1 - Math.max(0, t.radii - 4) * 0.2) * 3,
      grid: clamp(1 - Math.max(0, t.off_grid_ratio - 0.1) / 0.4) * 5,
    };
  };
  const share = mean(withTokens.map((p) => Object.values(parts(p)).reduce((a, b) => a + b, 0) / 25));
  const notes = [
    ...worst(withTokens, (p) => Math.max(0, p.metrics.tokens!.off_grid_ratio - 0.1), (p) => `${where(p)}: ${Math.round(p.metrics.tokens!.off_grid_ratio * 100)}% of spacing off the 4 px grid`, 2),
    ...worst(withTokens, (p) => Math.max(0, p.metrics.tokens!.bg_colors - 12) + Math.max(0, p.metrics.tokens!.text_colors - 8),
      (p) => `${where(p)}: ${p.metrics.tokens!.bg_colors} background and ${p.metrics.tokens!.text_colors} text colours`, 1),
    ...worst(withTokens, (p) => Math.max(0, p.metrics.tokens!.font_families - 2), (p) => `${where(p)}: ${p.metrics.tokens!.font_families} font families`, 1),
    ...worst(withTokens, (p) => Math.max(0, p.metrics.tokens!.radii - 4), (p) => `${where(p)}: ${p.metrics.tokens!.radii} corner radii`, 1),
    ...worst(withTokens, (p) => Math.max(0, p.metrics.tokens!.font_sizes - 7), (p) => `${where(p)}: ${p.metrics.tokens!.font_sizes} font sizes`, 1),
    ...worst(withTokens, (p) => Math.max(0, 30 - p.metrics.tokens!.css_vars), (p) => `${where(p)}: only ${p.metrics.tokens!.css_vars} CSS variables (design tokens)`, 1),
  ];
  return dimension('design_system', share, notes);
}

function uxFlows(pages: ScorePage[], ok: ScorePage[]): DimensionScore {
  if (pages.length === 0) return dimension('ux_flows', null, []);
  const withUx = ok.filter((p) => p.metrics.ux);
  const loads = ok.length / pages.length;
  const quiet = ok.length ? ok.filter((p) => p.metrics.console_errors === 0).length / ok.length : 0;
  const targets = withUx.length ? mean(withUx.map((p) => clamp(1 - p.metrics.ux!.small_targets / 8))) : 0;
  const text = withUx.length ? mean(withUx.map((p) => clamp(1 - p.metrics.ux!.tiny_text / 10))) : 0;
  const fits = withUx.length ? withUx.filter((p) => !p.metrics.ux!.overflow_x).length / withUx.length : 0;
  const structure = withUx.length ? mean(withUx.map((p) => (p.metrics.ux!.h1 === 1 ? 0.5 : 0) + (p.metrics.ux!.has_main ? 0.5 : 0))) : 0;
  // A route that does not load breaks its flow outright, so the share of routes that load scales the rest.
  const share = loads * ((quiet * 4 + targets * 4 + text * 3 + fits * 5 + structure * 4) / 20);
  const failed = pages.filter((p) => p.status !== 'ok');
  const signatures = new Map<string, number>();
  for (const p of ok) for (const s of p.metrics.console_signatures) signatures.set(s, (signatures.get(s) ?? 0) + 1);
  const topSignature = [...signatures.entries()].sort((a, b) => b[1] - a[1])[0];
  const notes = [
    ...(failed.length ? [`${failed.length} of ${pages.length} pages did not load: ${failed.slice(0, 3).map((p) => `${where(p)}${p.error ? ` "${p.error.slice(0, 80)}"` : ''}`).join('; ')}`] : []),
    ...(topSignature ? [`console error on ${topSignature[1]} of ${ok.length} pages: ${topSignature[0].slice(0, 120)}`] : []),
    ...worst(withUx, (p) => (p.metrics.ux!.overflow_x ? 1 : 0), (p) => `${where(p)}: page wider than the screen`, 2),
    ...worst(withUx, (p) => p.metrics.ux!.small_targets, (p) => `${where(p)}: ${p.metrics.ux!.small_targets} tap targets under 24 px`, 1),
    ...worst(withUx, (p) => p.metrics.ux!.tiny_text, (p) => `${where(p)}: ${p.metrics.ux!.tiny_text} texts under 12 px`, 1),
    ...worst(withUx, (p) => (p.metrics.ux!.h1 === 1 ? 0 : 1) + (p.metrics.ux!.has_main ? 0 : 1), (p) => `${where(p)}: ${p.metrics.ux!.h1} h1${p.metrics.ux!.has_main ? '' : ', no main landmark'}`, 1),
  ];
  return dimension('ux_flows', share, notes);
}

function a11y(ok: ScorePage[]): DimensionScore {
  const withAxe = ok.filter((p) => p.metrics.axe);
  if (withAxe.length === 0) return dimension('a11y', null, []);
  const penalty = (p: ScorePage) => { const a = p.metrics.axe!; return a.critical * 0.4 + a.serious * 0.2 + a.moderate * 0.05 + a.minor * 0.01; };
  const share = mean(withAxe.map((p) => clamp(1 - penalty(p))));
  const notes = worst(withAxe, penalty, (p) => {
    const a = p.metrics.axe!;
    return `${where(p)}: axe ${a.critical} critical, ${a.serious} serious, ${a.moderate} moderate${a.rules.length ? ` (${a.rules.slice(0, 4).join(', ')})` : ''}`;
  }, 4);
  return dimension('a11y', share, notes);
}

function perf(ok: ScorePage[]): DimensionScore {
  const lcps = ok.map((p) => p.metrics.lcp_ms).filter((v): v is number => v !== null);
  const clss = ok.map((p) => p.metrics.cls).filter((v): v is number => v !== null);
  const lcp = p75(lcps);
  const cls = p75(clss);
  if (lcp === null && cls === null) return dimension('perf', null, []);
  const lcpShare = lcp === null ? null : lcp <= 2500 ? 1 : lcp <= 4000 ? 1 - (0.5 * (lcp - 2500)) / 1500 : clamp(0.5 - (0.5 * (lcp - 4000)) / 4000);
  const clsShare = cls === null ? null : cls <= 0.1 ? 1 : cls <= 0.25 ? 1 - (0.5 * (cls - 0.1)) / 0.15 : clamp(0.5 - (0.5 * (cls - 0.25)) / 0.25);
  const weights = (lcpShare === null ? 0 : 9) + (clsShare === null ? 0 : 6);
  const share = ((lcpShare ?? 0) * 9 + (clsShare ?? 0) * 6) / weights;
  const notes = [
    ...(lcp !== null && lcp > 2500 ? [`LCP p75 ${(lcp / 1000).toFixed(1)} s (good is 2.5 s); slowest: ${worst(ok, (p) => p.metrics.lcp_ms ?? 0, (p) => `${where(p)} ${((p.metrics.lcp_ms ?? 0) / 1000).toFixed(1)} s`, 2).join(', ')}`] : []),
    ...(cls !== null && cls > 0.1 ? [`CLS p75 ${cls.toFixed(2)} (good is 0.1); worst: ${worst(ok, (p) => p.metrics.cls ?? 0, (p) => `${where(p)} ${(p.metrics.cls ?? 0).toFixed(2)}`, 2).join(', ')}`] : []),
  ];
  return dimension('perf', share, notes);
}

/** Labels of every loaded page, each once. */
export function crawlLabels(pages: ScorePage[]): string[] {
  return [...new Set(pages.filter((p) => p.status === 'ok').flatMap((p) => p.metrics.labels))];
}

/**
 * The scorecard of one crawl. `modelFound` are features the model proved from a label (already checked against the
 * labels by the caller); `model` says whether and at what cost it ran. `checkFunction` false (the registry's
 * reaches_flows) leaves the function dimension unmeasured and claims no feature missing.
 */
export function scoreDemo(input: {
  runId: string; domain: Domain; pages: ScorePage[]; checkFunction?: boolean;
  modelFound?: Array<{ id: string; evidence: string }>; model?: { used: boolean; cost_usd: number; note: string };
}): DemoScorecard {
  const checkFunction = input.checkFunction ?? true;
  const pages = input.pages.filter((p) => p.route !== 'login' || p.status !== 'ok');
  const ok = pages.filter((p) => p.status === 'ok');
  // Route names come from the registry (our own entry), so a route such as "kiosk" is evidence of the feature too.
  const routes = [...new Set(ok.map((p) => `route: ${p.route.replace(/-/g, ' ')}`))];
  const rules = matchFeatures(input.domain, [...crawlLabels(ok), ...routes]);
  const byModel = checkFunction ? (input.modelFound ?? []).filter((f) => rules.missing.includes(f.id)) : [];
  const found = [...rules.found.map((f) => ({ ...f, by: 'rules' as const })), ...byModel.map((f) => ({ ...f, by: 'model' as const }))];
  const missing = checkFunction ? rules.missing.filter((id) => !byModel.some((f) => f.id === id)) : [];
  const checklist = INDUSTRY_FEATURES[input.domain];
  const labelOf = (id: string) => checklist.find((f) => f.id === id)?.label ?? id;
  const dimensions: Record<Dimension, DimensionScore> = {
    design_system: designSystem(ok),
    ux_flows: uxFlows(pages, ok),
    function: !checkFunction
      ? dimension('function', null, [NOT_REACHED])
      : checklist.length === 0 || ok.length === 0
        ? dimension('function', null, [])
        : dimension('function', found.length / checklist.length, missing.length ? [`${MISSING_NOTE}${missing.map(labelOf).join(', ')}`] : []),
    a11y: a11y(ok),
    perf: perf(ok),
  };
  const model = input.model ?? { used: false, cost_usd: 0, note: 'rules only' };
  const base = { rubric: RUBRIC_VERSION, run_id: input.runId, domain: input.domain, pages: pages.length, pages_ok: ok.length, dimensions, features: { found, missing, model } };
  if (ok.length === 0) return { ...base, unmeasured: true, score: null, weakest: null };
  const measured = (Object.keys(DIMENSIONS) as Dimension[]).filter((d) => dimensions[d].measured);
  const points = measured.reduce((sum, d) => sum + dimensions[d].points, 0);
  const max = measured.reduce((sum, d) => sum + dimensions[d].max, 0);
  const weakest = [...measured].sort((a, b) => dimensions[a].ratio - dimensions[b].ratio || UI_FIRST.indexOf(a) - UI_FIRST.indexOf(b))[0] ?? null;
  return { ...base, unmeasured: false, score: Math.round((points / max) * 100), weakest };
}
