import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hubVision, readVisionAnswer, type VisionFn } from '../src/ai/uiVision';
import { TOOLS } from '../src/mcp/tools';
import { UI_CHECK_TOOLS } from '../src/mcp/uiCheckTools';
import {
  DEFAULT_RUBRIC, baselineAction, combineVerdict, diffPixels, parseRubric, pixelExceeds, pngInfo, rateVital, scoreRubric,
  summariseAxe, summariseVitals, worstVerdict, type AxeSummary, type Rgba, type VitalsSummary,
} from '../src/services/uiCheck';
import { getUiBaseline, listUiChecks, recordUiCheck, setUiBaseline } from '../src/services/uiCheckStore';
import { decodePng, encodePng } from '../scripts/ui-check/png.mjs';
import { AGENT, OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

const solid = (width: number, height: number, rgba: [number, number, number, number]): Rgba => {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return { width, height, data };
};
const png = (rgba: [number, number, number, number], width = 4, height = 3): Buffer => encodePng(solid(width, height, rgba));
const b64 = (buffer: Buffer): string => buffer.toString('base64');

describe('diffPixels', () => {
  it('identical images differ nowhere', () => {
    expect(diffPixels(solid(10, 10, [9, 9, 9, 255]), solid(10, 10, [9, 9, 9, 255]))).toEqual({ changed: 0, total: 100, ratio: 0, sizeMismatch: false });
  });

  it('counts a single changed pixel', () => {
    const a = solid(10, 10, [0, 0, 0, 255]);
    const b = solid(10, 10, [0, 0, 0, 255]);
    b.data.set([255, 255, 255, 255], 4 * 37);
    expect(diffPixels(a, b)).toMatchObject({ changed: 1, total: 100, ratio: 0.01, sizeMismatch: false });
  });

  it.each([
    // colour threshold 0.1 -> 25.5 -> limit 26 (rounded): a move of exactly the limit is not a difference
    { delta: 26, differs: false }, { delta: 27, differs: true }, { delta: 0, differs: false },
  ])('colour move of $delta differs=$differs (threshold edge)', ({ delta, differs }) => {
    const a = solid(2, 2, [100, 100, 100, 255]);
    const b = solid(2, 2, [100 + delta, 100, 100, 255]);
    expect(diffPixels(a, b, 0.1).changed).toBe(differs ? 4 : 0);
  });

  it('an alpha-only change counts', () => {
    expect(diffPixels(solid(1, 1, [1, 2, 3, 255]), solid(1, 1, [1, 2, 3, 0])).changed).toBe(1);
  });

  it('a size mismatch is a total difference, never aligned', () => {
    expect(diffPixels(solid(4, 4, [0, 0, 0, 255]), solid(4, 5, [0, 0, 0, 255]))).toEqual({ changed: 20, total: 20, ratio: 1, sizeMismatch: true });
  });

  it('refuses a short buffer, an empty image and a bad threshold', () => {
    expect(() => diffPixels({ width: 4, height: 4, data: new Uint8Array(8) }, solid(4, 4, [0, 0, 0, 0]))).toThrow(RangeError);
    expect(() => diffPixels({ width: 0, height: 0, data: new Uint8Array(0) }, solid(1, 1, [0, 0, 0, 0]))).toThrow(RangeError);
    expect(() => diffPixels(solid(1, 1, [0, 0, 0, 0]), solid(1, 1, [0, 0, 0, 0]), 1.5)).toThrow(RangeError);
  });

  it.each([
    { ratio: 0.01, max: 0.01, exceeds: false }, { ratio: 0.0100001, max: 0.01, exceeds: true }, { ratio: 0, max: 0, exceeds: false }, { ratio: 1e-9, max: 0, exceeds: true },
  ])('pixelExceeds($ratio, $max) = $exceeds', ({ ratio, max, exceeds }) => {
    expect(pixelExceeds(ratio, max)).toBe(exceeds);
  });
});

describe('png codec and header', () => {
  it('round-trips pixels and reads the header', () => {
    const image = solid(5, 4, [10, 20, 30, 255]);
    image.data.set([200, 100, 50, 128], 4 * 7);
    const bytes = encodePng(image);
    expect(pngInfo(bytes)).toEqual({ width: 5, height: 4 });
    const back = decodePng(bytes);
    expect([back.width, back.height]).toEqual([5, 4]);
    expect(Buffer.from(back.data).equals(Buffer.from(image.data))).toBe(true);
  });

  it.each([
    ['empty', new Uint8Array(0)], ['text', new TextEncoder().encode('GIF89a not a png file at all, long enough to pass the length check')],
  ])('pngInfo refuses %s', (_label, bytes) => {
    expect(pngInfo(bytes)).toBeNull();
  });

  it('pngInfo refuses a zero-sized header', () => {
    const bytes = Uint8Array.from(encodePng(solid(2, 2, [0, 0, 0, 255])));
    new DataView(bytes.buffer).setUint32(16, 0);
    expect(pngInfo(bytes)).toBeNull();
  });
});

describe('baselineAction (update only on the explicit flag)', () => {
  it.each([
    { explicit: true, exists: true, action: 'set' }, { explicit: true, exists: false, action: 'set' },
    { explicit: false, exists: true, action: 'keep' }, { explicit: undefined, exists: true, action: 'keep' },
    { explicit: 'true', exists: true, action: 'keep' }, { explicit: 1, exists: false, action: 'missing' },
    { explicit: undefined, exists: false, action: 'missing' },
  ])('explicit=$explicit exists=$exists -> $action', ({ explicit, exists, action }) => {
    expect(baselineAction({ explicit, exists })).toBe(action);
  });
});

describe('rubric', () => {
  const rubric = parseRubric({
    pass_score: 70,
    criteria: [{ id: 'layout', label: 'Layout', weight: 3, min: 4 }, { id: 'text', label: 'Text', weight: 1 }],
  });

  it.each([
    { scores: { layout: 10, text: 10 }, total: 100, pass: true },
    { scores: { layout: 7, text: 7 }, total: 70, pass: true }, // total equal to the pass score passes
    { scores: { layout: 6.8, text: 7 }, total: 68.5, pass: false },
    { scores: { layout: 6.99, text: 6.99 }, total: 69.9, pass: false }, // rounds to 69.9, still under
    { scores: { layout: 3, text: 10 }, total: 47.5, pass: false }, // under its own floor
    { scores: { layout: 10 }, total: 75, pass: false }, // text missing counts 0 and fails
    { scores: { layout: 10, text: 11 }, total: 75, pass: false }, // out of range = missing
    { scores: { layout: 10, text: 'ten' }, total: 75, pass: false },
    { scores: { layout: 10, text: Number.NaN }, total: 75, pass: false },
    { scores: { layout: 10, text: 10, extra: 0 }, total: 100, pass: true },
  ])('scores $scores -> $total pass=$pass', ({ scores, total, pass }) => {
    const result = scoreRubric(rubric, scores as Record<string, unknown>);
    expect(result.total).toBe(total);
    expect(result.pass).toBe(pass);
  });

  it('names missing criteria and floors', () => {
    expect(scoreRubric(rubric, { layout: 2 })).toMatchObject({ missing: ['text'], belowMin: ['layout'] });
  });

  it('ignores inherited keys such as constructor', () => {
    const odd = parseRubric({ criteria: [{ id: 'constructor', label: 'x', weight: 1 }] });
    expect(scoreRubric(odd, {}).missing).toEqual(['constructor']);
  });

  it.each([
    [null], [[]], [{}], [{ criteria: [] }], [{ criteria: [{ id: 'A', label: 'x', weight: 1 }] }],
    [{ criteria: [{ id: 'a', label: 'x', weight: 0 }] }], [{ criteria: [{ id: 'a', label: '', weight: 1 }] }],
    [{ criteria: [{ id: 'a', label: 'x', weight: 1 }, { id: 'a', label: 'y', weight: 1 }] }],
    [{ criteria: [{ id: 'a', label: 'x', weight: 1, min: 11 }] }], [{ criteria: [{ id: 'a', label: 'x', weight: 1 }], pass_score: 101 }],
    [{ criteria: [{ id: 'a', label: 'x', weight: 1, bonus: 1 }] }], [{ criteria: [{ id: 'a', label: 'x', weight: 1 }], extra: 1 }],
  ])('refuses invalid rubric %j', (raw) => {
    expect(() => parseRubric(raw)).toThrow(RangeError);
  });

  it('the default rubric is itself valid', () => {
    expect(() => parseRubric({ criteria: DEFAULT_RUBRIC.criteria, pass_score: DEFAULT_RUBRIC.passScore })).not.toThrow();
  });
});

describe('summariseAxe', () => {
  const v = (id: string, impact: unknown, nodes: unknown = []) => ({ id, impact, help: `help ${id}`, nodes });

  it('none: not blocking, no worst', () => {
    expect(summariseAxe([])).toMatchObject({ total: 0, worst: null, blocking: false, top: [] });
    expect(summariseAxe(null)).toMatchObject({ total: 0, blocking: false });
  });

  it('minor and moderate only never block', () => {
    const s = summariseAxe([v('a', 'minor'), v('b', 'moderate')]);
    expect(s).toMatchObject({ total: 2, worst: 'moderate', blocking: false });
  });

  it('serious or critical blocks and ranks first', () => {
    const s = summariseAxe([v('m', 'moderate', [1, 2, 3]), v('c', 'critical', [1]), v('s', 'serious', [1, 2])]);
    expect(s.blocking).toBe(true);
    expect(s.worst).toBe('critical');
    expect(s.top.map((x) => x.id)).toEqual(['c', 's', 'm']);
    expect(s.counts).toEqual({ minor: 0, moderate: 1, serious: 1, critical: 1 });
  });

  it('ties break by affected nodes, then by id; the list is capped', () => {
    const s = summariseAxe([v('b', 'serious', 1), v('a', 'serious', [1, 2]), v('c', 'serious', 1)], 2);
    expect(s.top.map((x) => x.id)).toEqual(['a', 'b']);
  });

  it.each([[null], [undefined], ['severe'], [42]])('an impact of %j is read as moderate and kept', (impact) => {
    const s = summariseAxe([v('x', impact)]);
    expect(s).toMatchObject({ total: 1, worst: 'moderate', blocking: false });
  });
});

describe('rateVital / summariseVitals borders', () => {
  it.each([
    ['lcp', 2500, 'good'], ['lcp', 2500.1, 'needs-improvement'], ['lcp', 4000, 'needs-improvement'], ['lcp', 4000.1, 'poor'],
    ['cls', 0.1, 'good'], ['cls', 0.11, 'needs-improvement'], ['cls', 0.25, 'needs-improvement'], ['cls', 0.2501, 'poor'],
    ['inp', 200, 'good'], ['inp', 201, 'needs-improvement'], ['inp', 500, 'needs-improvement'], ['inp', 501, 'poor'],
    ['lcp', 0, 'good'], ['lcp', -1, 'not_measured'], ['cls', Number.NaN, 'not_measured'], ['inp', null, 'not_measured'], ['inp', '300', 'not_measured'],
  ] as const)('%s %s -> %s', (name, value, rating) => {
    expect(rateVital(name, value)).toBe(rating);
  });

  it('overall is the worst measured rating', () => {
    expect(summariseVitals({ lcp: 1000, cls: 0.2, inp: 100 }).overall).toBe('needs-improvement');
    expect(summariseVitals({ lcp: 5000, cls: 0, inp: 100 }).overall).toBe('poor');
    expect(summariseVitals({ lcp: 1000 }).overall).toBe('good');
    expect(summariseVitals({}).overall).toBe('not_measured');
    expect(summariseVitals(null).values).toEqual({ lcp: null, cls: null, inp: null });
  });
});

describe('combineVerdict matrix', () => {
  const cleanAxe: AxeSummary = summariseAxe([]);
  const badAxe: AxeSummary = summariseAxe([{ id: 'x', impact: 'serious', nodes: [1] }]);
  const goodVitals: VitalsSummary = summariseVitals({ lcp: 1000, cls: 0, inp: 50 });
  const poorVitals: VitalsSummary = summariseVitals({ lcp: 9000 });
  const base = { pixelRatio: 0 as number | null, visionScore: 90 as number | null, axe: cleanAxe as AxeSummary | null, vitals: goodVitals as VitalsSummary | null };

  it.each([
    { name: 'all good', input: base, verdict: 'pass' },
    { name: 'pixel over + vision low', input: { ...base, pixelRatio: 0.5, visionScore: 40 }, verdict: 'fail' },
    { name: 'pixel over + vision pass = intended change', input: { ...base, pixelRatio: 0.5, visionScore: 90 }, verdict: 'pass' },
    { name: 'pixel over + vision not run', input: { ...base, pixelRatio: 0.5, visionScore: null }, verdict: 'incomplete' },
    { name: 'pixel ok + vision low = needs a person', input: { ...base, pixelRatio: 0, visionScore: 40 }, verdict: 'incomplete' },
    { name: 'pixel exactly at the limit passes', input: { ...base, pixelRatio: 0.01 }, verdict: 'pass' },
    { name: 'serious axe', input: { ...base, axe: badAxe }, verdict: 'fail' },
    { name: 'serious axe beats a not-run part', input: { ...base, axe: badAxe, visionScore: null }, verdict: 'fail' },
    { name: 'poor vital', input: { ...base, vitals: poorVitals }, verdict: 'fail' },
    { name: 'needs-improvement vital is not a failure', input: { ...base, vitals: summariseVitals({ lcp: 3000 }) }, verdict: 'pass' },
    { name: 'no baseline', input: { ...base, pixelRatio: null }, verdict: 'incomplete' },
    { name: 'no vision (no key)', input: { ...base, visionScore: null }, verdict: 'incomplete' },
    { name: 'axe not run', input: { ...base, axe: null }, verdict: 'incomplete' },
    { name: 'vitals not measured', input: { ...base, vitals: summariseVitals({}) }, verdict: 'incomplete' },
    { name: 'NaN ratio is not a pass', input: { ...base, pixelRatio: Number.NaN }, verdict: 'incomplete' },
    { name: 'vision pass flag (floor) overrides the total', input: { ...base, visionScore: 95, visionPass: false }, verdict: 'incomplete' },
    { name: 'vision floor + pixel over = fail', input: { ...base, pixelRatio: 0.9, visionScore: 95, visionPass: false }, verdict: 'fail' },
  ])('$name -> $verdict', ({ input, verdict }) => {
    expect(combineVerdict(input).verdict).toBe(verdict);
  });

  it('never reports a pass while a part did not run', () => {
    for (const hole of [{ pixelRatio: null }, { visionScore: null }, { axe: null }, { vitals: null }]) {
      expect(combineVerdict({ ...base, ...hole }).verdict).not.toBe('pass');
    }
  });

  it('reports the parts and a reason', () => {
    const r = combineVerdict({ ...base, pixelRatio: 0.5, visionScore: 40 });
    expect(r.parts).toEqual({ pixel: 'fail', vision: 'fail', axe: 'pass', vitals: 'pass' });
    expect(r.reasons[0]).toContain('pixel regression');
  });

  it.each([
    [[], 'incomplete'], [['pass'], 'pass'], [['pass', 'incomplete'], 'incomplete'], [['incomplete', 'fail', 'pass'], 'fail'],
  ] as const)('worstVerdict(%j) = %s', (verdicts, expected) => {
    expect(worstVerdict(verdicts)).toBe(expected);
  });
});

describe('vision answer parsing', () => {
  it.each([
    ['{"scores":{"layout":8},"summary":"ok"}', { scores: { layout: 8 }, summary: 'ok' }],
    ['Here you go:\n```json\n{"scores":{"layout":8}}\n```', { scores: { layout: 8 }, summary: '' }],
    ['no json', null], ['{"scores": [1,2]}', null], ['{"summary":"x"}', null], ['{broken', null], ['{"scores":{"a":1}', null],
  ])('%s', (text, expected) => {
    expect(readVisionAnswer(text)).toEqual(expected);
  });

  it('without an API key the outcome is no_key, never a score', async () => {
    const env = testEnv();
    const outcome = await hubVision(env)({ imageBase64: 'AAAA', rubric: DEFAULT_RUBRIC, page: 'home', viewport: 'mobile', scheme: 'light' });
    expect(outcome).toMatchObject({ ok: false, reason: 'no_key', costUsd: 0 });
  });
});

// ------------------------------------------------------------------------------------------------ store and tools

function setup() {
  return testEnv();
}
const SLOTS = (['mobile', 'tablet', 'desktop'] as const).flatMap((viewport) => (['light', 'dark'] as const).map((scheme) => ({ viewport, scheme })));
const goodVision = (total = 9): VisionFn => async () => ({
  ok: true, scores: { layout: total, legibility: total, consistency: total, state: total }, summary: 'fine', costUsd: 0.002, model: 'm',
});
const noVision: VisionFn = async () => ({ ok: false, reason: 'no_key', detail: 'no key', costUsd: 0 });

async function seedBaselines(env: ReturnType<typeof setup>, image: Buffer, page = 'home') {
  for (const slot of SLOTS) {
    await setUiBaseline(ctxOf(env, OWNER), { project: 'pad-order', page, ...slot, png_base64: b64(image), reason: 'first baseline' });
  }
}
const shotsOf = (image: Buffer, extra: Record<string, unknown> = {}) => SLOTS.map((slot) => ({
  ...slot, png_base64: b64(image), axe: { violations: [] }, vitals: { lcp: 1000, cls: 0, inp: 50 }, ...extra,
}));
const run = (env: ReturnType<typeof setup>, shots: unknown[], vision: VisionFn, extra: Record<string, unknown> = {}) =>
  recordUiCheck(ctxOf(env, AGENT), { project: 'pad-order', name: 'home', url: 'https://app.example/home?token=SECRET#x', shots, ...extra }, vision);

describe('record_ui_check', () => {
  const white = png([255, 255, 255, 255]);

  it('passes only with the full matrix, a baseline match, vision, axe and vitals, and stores the run', async () => {
    const env = setup();
    await seedBaselines(env, white);
    const result = await run(env, shotsOf(white), goodVision());
    expect(result).toMatchObject({ verdict: 'pass', shots: 6 });
    expect(result.vision_cost_usd).toBeCloseTo(0.012);
    const row = await env.DB.prepare('SELECT * FROM ui_check_runs WHERE id = ?').bind(result.id).first<Record<string, unknown>>();
    expect(row).toMatchObject({ project_id: 'pad-order', name: 'home', verdict: 'pass', shots: 6, url: 'https://app.example/home' });
    expect(JSON.stringify(row)).not.toContain('SECRET');
    expect(JSON.parse(String(row?.parts))).toEqual({ pixel: 'pass', vision: 'pass', axe: 'pass', vitals: 'pass' });
    expect(result.report.shots.every((s) => s.r2_key && (env.FILES as unknown as { store: Map<string, unknown> }).store.has(s.r2_key))).toBe(true);
  });

  it('no AI key: the vision part is not_run and the run is not a pass', async () => {
    const env = setup();
    await seedBaselines(env, white);
    const result = await run(env, shotsOf(white), noVision);
    expect(result.verdict).toBe('incomplete');
    expect(result.report.shots[0]!.parts.vision).toBe('not_run');
    expect(result.report.shots[0]!.vision).toEqual({ not_run: 'no_key: no key' });
  });

  it('a partial matrix cannot pass', async () => {
    const env = setup();
    await seedBaselines(env, white);
    const result = await run(env, shotsOf(white).slice(0, 2), goodVision());
    expect(result.verdict).toBe('incomplete');
    expect(result.reasons.join(' ')).toContain('partial matrix');
  });

  it('a critical axe violation fails the run', async () => {
    const env = setup();
    await seedBaselines(env, white);
    const shots = shotsOf(white);
    shots[3] = { ...shots[3]!, axe: { violations: [{ id: 'button-name', impact: 'critical', help: 'Buttons need names', nodes: [{}] }] } } as never;
    expect((await run(env, shots, goodVision())).verdict).toBe('fail');
  });

  it('a poor vital fails the run', async () => {
    const env = setup();
    await seedBaselines(env, white);
    const shots = shotsOf(white);
    shots[0] = { ...shots[0]!, vitals: { lcp: 6000, cls: 0, inp: 10 } } as never;
    expect((await run(env, shots, goodVision())).verdict).toBe('fail');
  });

  it('pixel regression: fail with low vision, pass with good vision', async () => {
    const env = setup();
    await seedBaselines(env, white);
    const black = png([0, 0, 0, 255]);
    const baselineSha = (await getUiBaseline(ctxOf(env, OWNER), { project: 'pad-order', page: 'home', viewport: 'mobile', scheme: 'light' }) as { sha256: string }).sha256;
    const changed = shotsOf(black, { diff_ratio: 0.4, baseline_sha256: baselineSha });
    expect((await run(env, changed, goodVision(3))).verdict).toBe('fail');
    const accepted = await run(env, changed, goodVision(9));
    expect(accepted.verdict).toBe('pass');
    expect(accepted.report.shots[0]!.reasons.join(' ')).toContain('update the baseline');
  });

  it('a runner that diffed against a stale baseline does not count as a pixel check', async () => {
    const env = setup();
    await seedBaselines(env, white);
    const result = await run(env, shotsOf(png([0, 0, 0, 255]), { diff_ratio: 0, baseline_sha256: 'a'.repeat(64) }), goodVision());
    expect(result.verdict).toBe('incomplete');
    expect(result.report.shots[0]).toMatchObject({ diff_ratio: null, pixel_note: 'runner diffed against a baseline that has since changed' });
  });

  it('a differing image with no diff from the runner is not claimed identical', async () => {
    const env = setup();
    await seedBaselines(env, white);
    const result = await run(env, shotsOf(png([0, 0, 0, 255])), goodVision());
    expect(result.report.shots[0]!.parts.pixel).toBe('not_run');
  });

  it('no baseline: pixel is not_run, and recording never creates one', async () => {
    const env = setup();
    const result = await run(env, shotsOf(white), goodVision(), { baseline_updated: false });
    expect(result.verdict).toBe('incomplete');
    expect(result.report.shots[0]!.pixel_note).toBe('no baseline stored');
    expect(await getUiBaseline(ctxOf(env, OWNER), { project: 'pad-order', page: 'home' })).toEqual({ baselines: [] });
  });

  it('a shot with a runner error is not measured, not passed', async () => {
    const env = setup();
    await seedBaselines(env, white);
    const shots = shotsOf(white);
    shots[1] = { ...shots[1]!, error: 'axe-core is not installed' } as never;
    const result = await run(env, shots, goodVision());
    expect(result.verdict).toBe('incomplete');
    expect(result.report.shots[1]!.reasons.join(' ')).toContain('runner error');
  });

  it.each([
    ['unknown project', { project: 'nope' }], ['bad url', { url: 'ftp://x' }], ['bad name', { name: '../x' }],
    ['no shots', { shots: [] }], ['bad rubric', { rubric: { criteria: [] } }], ['bad request code', { request: 'abc' }],
    ['unknown request', { request: 'RT-9999' }], ['bad ratio', { pixel_max_ratio: 2 }],
  ])('refuses %s', async (_label, patch) => {
    const env = setup();
    await expect(recordUiCheck(ctxOf(env, AGENT), { project: 'pad-order', name: 'home', url: 'https://a.example/', shots: shotsOf(white).slice(0, 1), ...patch }, goodVision()))
      .rejects.toMatchObject({ status: 400 });
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM ui_check_runs').first<{ n: number }>())?.n).toBe(0);
  });

  it.each([
    ['not base64', '!!!!'], ['not a png', b64(Buffer.from('hello world hello world hello world hello world'))], ['too large', 'A'.repeat(5 * 1024 * 1024)],
  ])('refuses a PNG that is %s and stores nothing', async (_label, data) => {
    const env = setup();
    await expect(run(env, [{ viewport: 'mobile', scheme: 'light', png_base64: data }], goodVision())).rejects.toMatchObject({ status: 400 });
    expect((env.FILES as unknown as { store: Map<string, unknown> }).store.size).toBe(0);
  });

  it('refuses a repeated viewport x scheme and a bad axe block', async () => {
    const env = setup();
    const one = shotsOf(white)[0]!;
    await expect(run(env, [one, one], goodVision())).rejects.toMatchObject({ status: 400 });
    await expect(run(env, [{ ...one, axe: { violations: 'x' } }], goodVision())).rejects.toMatchObject({ status: 400 });
  });

  it('is for the owner or an agent, not a partner or viewer', async () => {
    const env = setup();
    for (const actor of [PARTNER, VIEWER]) {
      await expect(recordUiCheck(ctxOf(env, actor), { project: 'pad-order', name: 'home', url: 'https://a.example/', shots: [] }, goodVision())).rejects.toMatchObject({ status: 403 });
    }
    expect((await recordUiCheck(ctxOf(env, OWNER), { project: 'pad-order', name: 'home', url: 'https://a.example/', shots: shotsOf(white).slice(0, 1) }, goodVision())).verdict).toBe('incomplete');
  });
});

describe('baselines', () => {
  const white = png([255, 255, 255, 255]);
  const slot = { project: 'pad-order', page: 'home', viewport: 'mobile', scheme: 'dark' };

  it('sets, reads back with its image, replaces and removes the old image', async () => {
    const env = setup();
    const owner = ctxOf(env, OWNER);
    const first = await setUiBaseline(owner, { ...slot, png_base64: b64(white), reason: 'first baseline' });
    expect(first).toMatchObject({ set: true, replaced: false, width: 4, height: 3 });
    const got = await getUiBaseline(owner, { ...slot, include_image: true }) as { exists: boolean; sha256: string; png_base64: string };
    expect(got.exists).toBe(true);
    expect(got.sha256).toBe(first.sha256);
    expect(Buffer.from(got.png_base64, 'base64').equals(white)).toBe(true);
    const store = (env.FILES as unknown as { store: Map<string, unknown> }).store;
    const black = png([0, 0, 0, 255]);
    const second = await setUiBaseline(ctxOf(env, AGENT), { ...slot, png_base64: b64(black), reason: 'dark theme redesign' });
    expect(second).toMatchObject({ replaced: true });
    expect(second.sha256).not.toBe(first.sha256);
    expect([...store.keys()].filter((k) => k.startsWith('ui-baselines/'))).toHaveLength(1);
    expect(await getUiBaseline(owner, { ...slot, scheme: 'light' })).toEqual({ exists: false });
    expect((await getUiBaseline(owner, { project: 'pad-order', page: 'home' }) as { baselines: unknown[] }).baselines).toHaveLength(1);
  });

  it('is keyed by project, page, viewport and scheme', async () => {
    const env = setup();
    const owner = ctxOf(env, OWNER);
    await setUiBaseline(owner, { ...slot, png_base64: b64(white), reason: 'first baseline' });
    await setUiBaseline(owner, { ...slot, page: 'cart', png_base64: b64(white), reason: 'first baseline' });
    await setUiBaseline(owner, { ...slot, project: 'site-backup', png_base64: b64(white), reason: 'first baseline' });
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM ui_baselines').first<{ n: number }>())?.n).toBe(3);
  });

  it.each([
    ['no reason', { reason: '' }], ['short reason', { reason: 'x' }], ['bad viewport', { viewport: 'phone' }], ['bad scheme', { scheme: 'sepia' }],
    ['bad page', { page: 'a/b' }], ['not a png', { png_base64: b64(Buffer.from('hello world hello world hello world hello world')) }],
  ])('refuses %s and writes nothing', async (_label, patch) => {
    const env = setup();
    await expect(setUiBaseline(ctxOf(env, OWNER), { ...slot, png_base64: b64(white), reason: 'first baseline', ...patch })).rejects.toMatchObject({ status: 400 });
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM ui_baselines').first<{ n: number }>())?.n).toBe(0);
    expect((env.FILES as unknown as { store: Map<string, unknown> }).store.size).toBe(0);
  });

  it('only the owner or an agent writes; the team reads; include_image needs a slot', async () => {
    const env = setup();
    for (const actor of [PARTNER, VIEWER]) {
      await expect(setUiBaseline(ctxOf(env, actor), { ...slot, png_base64: b64(white), reason: 'first baseline' })).rejects.toMatchObject({ status: 403 });
      await expect(getUiBaseline(ctxOf(env, actor), slot)).rejects.toMatchObject({ status: 403 });
    }
    await expect(getUiBaseline(ctxOf(env, OWNER), { project: 'pad-order', page: 'home', include_image: true })).rejects.toMatchObject({ status: 400 });
  });
});

describe('list_ui_checks', () => {
  const white = png([255, 255, 255, 255]);

  it('lists a project newest first, reads one run with its report, and needs exactly one selector', async () => {
    const env = setup();
    const a = await run(env, shotsOf(white).slice(0, 1), noVision);
    const b = await run(env, shotsOf(white).slice(0, 1), noVision);
    const owner = ctxOf(env, OWNER);
    const listed = await listUiChecks(owner, { project: 'pad-order' }) as { runs: Array<{ id: number; report?: unknown }> };
    expect(listed.runs.map((r) => r.id)).toEqual([b.id, a.id]);
    expect(listed.runs[0]!.report).toBeUndefined();
    const one = await listUiChecks(owner, { id: a.id }) as { runs: Array<{ report: { shots: unknown[] } }> };
    expect(one.runs[0]!.report.shots).toHaveLength(1);
    expect((await listUiChecks(owner, { project: 'pad-order', limit: 1 }) as { runs: unknown[] }).runs).toHaveLength(1);
    await expect(listUiChecks(owner, {})).rejects.toMatchObject({ status: 400 });
    await expect(listUiChecks(owner, { project: 'pad-order', id: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(listUiChecks(owner, { id: 999 })).rejects.toMatchObject({ status: 404 });
    await expect(listUiChecks(owner, { project: 'pad-order', limit: 500 })).rejects.toMatchObject({ status: 400 });
    await expect(listUiChecks(ctxOf(env, PARTNER), { project: 'pad-order' })).rejects.toMatchObject({ status: 403 });
  });
});

describe('MCP registration', () => {
  it('registers the four tools in TOOLS and keeps recording open to a cloud pass', () => {
    const names = UI_CHECK_TOOLS.map((t) => t.name);
    expect(names).toEqual(['record_ui_check', 'list_ui_checks', 'get_ui_baseline', 'set_ui_baseline']);
    for (const name of names) expect(TOOLS.some((t) => t.name === name)).toBe(true);
    const cloud = readFileSync(new URL('../src/mcp/cloud.ts', import.meta.url), 'utf8');
    const denied = /const DENIED = \[([^\]]*)\]/.exec(cloud)?.[1] ?? '';
    expect(denied).not.toContain('record_ui_check');
    // A session that changes the UI must not also reset the baseline it is judged against.
    expect(denied).toContain("'set_ui_baseline'");
    expect(denied).toContain("'confirm_rollback'");
  });
});
