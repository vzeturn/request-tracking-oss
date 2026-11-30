/**
 * Quality readout of a captured page (RT-0318, M1): accessibility findings from axe-core and loading figures from the
 * browser's own performance entries (LCP, CLS, FCP, TTFB, bytes). Runs inside the page the shot already opened, so it
 * measures what a person on that screen gets. axe-core is served by the hub itself at AXE_PATH (copied there by the
 * web build), so no third-party script is loaded into a signed-in page.
 */

export const AXE_PATH = '/vendor/axe.min.js';
/** WCAG 2.2 AA and best-practice rules: what the rubric's D10 asks for. */
export const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] as const;
export const IMPACTS = ['critical', 'serious', 'moderate', 'minor'] as const;
export type Impact = (typeof IMPACTS)[number];

export interface A11yFinding { rule: string; impact: Impact; help: string; nodes: number; example: string }
export interface Vitals {
  lcp_ms: number | null;
  cls: number;
  fcp_ms: number | null;
  ttfb_ms: number | null;
  dom_ready_ms: number | null;
  transfer_kb: number;
  script_kb: number;
  requests: number;
  /** The largest layout shifts (value, time, moved elements), so a CLS regression names its cause. */
  cls_sources?: string[];
}
export interface PageQuality {
  a11y: { counts: Record<Impact, number>; findings: A11yFinding[] } | { error: string };
  vitals: Vitals | { error: string };
}

/** Runs in the page; resolves once the buffered observers have delivered their entries. */
export const VITALS = `new Promise((resolve) => {
  let lcp = null, cls = 0;
  const shifts = [];
  const label = (n) => n && n.nodeType === 1 ? (n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\\s+/).slice(0, 2).join('.') : '')) : 'text';
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) { cls += e.value; shifts.push({ v: e.value, t: e.startTime, s: (e.sources || []).map((x) => label(x.node) + ' dy' + Math.round(x.currentRect.y - x.previousRect.y)).slice(0, 3).join(', ') }); } }).observe({ type: 'layout-shift', buffered: true }); } catch {}
  setTimeout(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const fcp = performance.getEntriesByName('first-contentful-paint')[0];
    const res = performance.getEntriesByType('resource');
    const kb = (n) => Math.round(n / 102.4) / 10;
    const bytes = (list) => list.reduce((s, r) => s + (r.transferSize || r.encodedBodySize || 0), 0);
    resolve({
      lcp_ms: lcp === null ? null : Math.round(lcp),
      cls: Math.round(cls * 1000) / 1000,
      fcp_ms: fcp ? Math.round(fcp.startTime) : null,
      ttfb_ms: nav ? Math.round(nav.responseStart) : null,
      dom_ready_ms: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
      transfer_kb: kb(bytes(res) + (nav ? nav.transferSize || 0 : 0)),
      script_kb: kb(bytes(res.filter((r) => r.initiatorType === 'script' || /\\.m?js(\\?|$)/.test(r.name)))),
      requests: res.length + 1,
      cls_sources: shifts.sort((a, b) => b.v - a.v).slice(0, 3).map((x) => x.v.toFixed(3) + ' @' + Math.round(x.t) + 'ms ' + x.s),
    });
  }, 300);
})`;

/** Runs in the page after AXE_PATH has loaded. */
export const AXE_RUN = `axe.run(document, { runOnly: { type: 'tag', values: ${JSON.stringify(AXE_TAGS)} }, resultTypes: ['violations'] })
  .then((r) => r.violations.map((v) => ({
    rule: v.id, impact: v.impact || 'minor', help: v.help, nodes: v.nodes.length,
    example: String((v.nodes[0] && v.nodes[0].target && v.nodes[0].target.join(' ')) || '').slice(0, 160),
  })))`;

/** Shapes raw axe findings: counts per impact plus the worst first, capped so the tool result stays readable. */
export function summariseA11y(findings: A11yFinding[], limit = 12): { counts: Record<Impact, number>; findings: A11yFinding[] } {
  const counts = Object.fromEntries(IMPACTS.map((impact) => [impact, 0])) as Record<Impact, number>;
  for (const finding of findings) {
    const impact = (IMPACTS as readonly string[]).includes(finding.impact) ? finding.impact : 'minor';
    counts[impact] += 1;
  }
  const rank = (impact: Impact): number => IMPACTS.indexOf(impact);
  const sorted = [...findings].sort((a, b) => rank(a.impact) - rank(b.impact) || b.nodes - a.nodes);
  return { counts, findings: sorted.slice(0, limit) };
}

/** Minimal slice of a puppeteer Page the readout needs, so it can be faked in tests. */
export interface QualityPage {
  evaluate(script: string): Promise<unknown>;
  addScriptTag(options: { url: string }): Promise<unknown>;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);

/** Measures vitals first (axe itself would add work to the page), then runs axe. A failure of one never hides the other. */
export async function readQuality(page: QualityPage, origin: string): Promise<PageQuality> {
  let vitals: PageQuality['vitals'];
  try {
    vitals = (await page.evaluate(VITALS)) as Vitals;
  } catch (error) {
    vitals = { error: message(error) };
  }
  let a11y: PageQuality['a11y'];
  try {
    await page.addScriptTag({ url: `${origin}${AXE_PATH}` });
    a11y = summariseA11y((await page.evaluate(AXE_RUN)) as A11yFinding[]);
  } catch (error) {
    a11y = { error: message(error) };
  }
  return { a11y, vitals };
}
