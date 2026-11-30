import { describe, expect, it } from 'vitest';
import { callInspectTool } from '../src/mcp/inspect';
import { createRequest } from '../src/services/requests';
import type { PageCapture } from '../src/services/pageShot';
import { AXE_PATH, readQuality, summariseA11y, type A11yFinding, type QualityPage, type Vitals } from '../src/services/pageQuality';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0318 M1: accessibility and loading figures read in the captured page. */

const VITALS: Vitals = { lcp_ms: 820, cls: 0.01, fcp_ms: 400, ttfb_ms: 90, dom_ready_ms: 500, transfer_kb: 310.2, script_kb: 250.1, requests: 14 };
const finding = (rule: string, impact: A11yFinding['impact'], nodes = 1): A11yFinding => ({ rule, impact, help: rule, nodes, example: 'main' });

function fakePage(axe: A11yFinding[] | Error, vitals: Vitals | Error = VITALS): QualityPage & { scripts: string[] } {
  const scripts: string[] = [];
  return {
    scripts,
    async addScriptTag({ url }) { scripts.push(url); },
    async evaluate(script) {
      const value = script.startsWith('axe.run') ? axe : vitals;
      if (value instanceof Error) throw value;
      return value;
    },
  };
}

describe('page quality readout (RT-0318)', () => {
  it('counts findings per impact and lists the worst first', () => {
    const summary = summariseA11y([finding('region', 'moderate', 9), finding('color-contrast', 'serious', 3), finding('button-name', 'critical'), finding('x', 'minor')]);
    expect(summary.counts).toEqual({ critical: 1, serious: 1, moderate: 1, minor: 1 });
    expect(summary.findings.map((f) => f.rule)).toEqual(['button-name', 'color-contrast', 'region', 'x']);
    expect(summariseA11y(Array.from({ length: 30 }, (_, i) => finding(`r${i}`, 'minor')), 5).findings).toHaveLength(5);
  });

  it('loads axe from the hub itself and returns vitals and findings', async () => {
    const page = fakePage([finding('color-contrast', 'serious', 2)]);
    const quality = await readQuality(page, 'https://rt.test');
    expect(page.scripts).toEqual([`https://rt.test${AXE_PATH}`]);
    expect(quality.vitals).toEqual(VITALS);
    expect(quality.a11y).toMatchObject({ counts: { serious: 1, critical: 0 } });
  });

  it('keeps the vitals when axe fails, and the findings when vitals fail', async () => {
    expect(await readQuality(fakePage(new Error('axe not loaded')), 'https://rt.test')).toMatchObject({ vitals: VITALS, a11y: { error: 'axe not loaded' } });
    expect(await readQuality(fakePage([], new Error('no perf')), 'https://rt.test')).toMatchObject({ vitals: { error: 'no perf' }, a11y: { counts: { critical: 0 } } });
  });

  it('returns the quality block in the page_screenshot result', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const quality = await readQuality(fakePage([finding('label', 'critical')]), 'https://rt.test');
    const capture: PageCapture = async () => ({ png: new Uint8Array([0x89, 0x50]), seen: { path: '/', headings: [], choices: [], buttons: [], rows: [], notes: [], text: '' }, quality });
    const result = await callInspectTool(env, 'page_screenshot', { id: `RT-${own.id}`, role: 'partner', page: 'list' }, undefined, undefined, capture);
    const meta = JSON.parse((result as { content: Array<{ text?: string }> }).content[0]!.text!);
    expect(meta.quality).toMatchObject({ vitals: { lcp_ms: 820 }, a11y: { counts: { critical: 1 } } });
  });
});
