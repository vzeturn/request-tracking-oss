/**
 * UI check, pure part (RT-1050 slice E, ADR 0137): everything that decides a verdict from measurements, with no I/O, no
 * imports and no bindings, so the Worker (src/services/uiCheckStore.ts), the capture runner (scripts/ui-check/run.mjs,
 * which loads this file directly) and the tests share one set of rules.
 */

export const VIEWPORTS = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 820, height: 1180 },
  desktop: { width: 1440, height: 900 },
} as const;
export const SCHEMES = ['light', 'dark'] as const;
export type ViewportName = keyof typeof VIEWPORTS;
export type Scheme = (typeof SCHEMES)[number];

export const isViewport = (value: unknown): value is ViewportName => typeof value === 'string' && Object.prototype.hasOwnProperty.call(VIEWPORTS, value);
export const isScheme = (value: unknown): value is Scheme => value === 'light' || value === 'dark';

/** Defaults of the verdict. A different value is an explicit choice of the caller, never a silent change here. */
export const DEFAULT_PIXEL_COLOR_THRESHOLD = 0.1;
export const DEFAULT_PIXEL_MAX_RATIO = 0.01;
export const DEFAULT_VISION_PASS_SCORE = 70;

// ---------------------------------------------------------------------------------------------------------- pixel diff

export interface Rgba { width: number; height: number; data: Uint8Array | Uint8ClampedArray }

export interface PixelDiff {
  /** Pixels whose colour moved by more than the threshold. With a size mismatch: every pixel of the larger image. */
  changed: number;
  total: number;
  /** changed / total, 0..1. */
  ratio: number;
  sizeMismatch: boolean;
}

/**
 * Compares two decoded RGBA images. A pixel differs when any channel (alpha included) moves by MORE than
 * `colorThreshold` (0..1 of 255); a move of exactly the threshold is not a difference. Images of different size are a
 * total difference (ratio 1), never an attempt to align them. Throws on a buffer shorter than width*height*4.
 */
export function diffPixels(a: Rgba, b: Rgba, colorThreshold = DEFAULT_PIXEL_COLOR_THRESHOLD): PixelDiff {
  if (!(colorThreshold >= 0 && colorThreshold <= 1)) throw new RangeError('colorThreshold must be between 0 and 1.');
  for (const image of [a, b]) {
    if (!Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1) {
      throw new RangeError('Image width and height must be positive integers.');
    }
    if (image.data.length < image.width * image.height * 4) throw new RangeError('Image buffer is shorter than width*height*4.');
  }
  if (a.width !== b.width || a.height !== b.height) {
    const total = Math.max(a.width * a.height, b.width * b.height);
    return { changed: total, total, ratio: 1, sizeMismatch: true };
  }
  const total = a.width * a.height;
  const limit = Math.round(colorThreshold * 255);
  let changed = 0;
  for (let i = 0; i < total * 4; i += 4) {
    if (
      Math.abs(a.data[i]! - b.data[i]!) > limit || Math.abs(a.data[i + 1]! - b.data[i + 1]!) > limit ||
      Math.abs(a.data[i + 2]! - b.data[i + 2]!) > limit || Math.abs(a.data[i + 3]! - b.data[i + 3]!) > limit
    ) changed += 1;
  }
  return { changed, total, ratio: changed / total, sizeMismatch: false };
}

/** True when the diff is a regression: strictly above the allowed ratio (a ratio equal to it passes). */
export const pixelExceeds = (ratio: number, maxRatio = DEFAULT_PIXEL_MAX_RATIO): boolean => ratio > maxRatio;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Width and height from a PNG's header, or null when the bytes are not a PNG with a sane IHDR. */
export function pngInfo(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 33) return null;
  if (PNG_SIGNATURE.some((byte, i) => bytes[i] !== byte)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!) !== 'IHDR') return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width >= 1 && height >= 1 && width <= 20_000 && height <= 40_000 ? { width, height } : null;
}

// ---------------------------------------------------------------------------------------------------------- baseline

export type BaselineAction = 'set' | 'keep' | 'missing';

/**
 * What a run does with the stored baseline. It is replaced only when the caller said so explicitly (`explicit === true`,
 * a real boolean: "true", 1 or an absent flag do not count); otherwise a present baseline is kept and an absent one is
 * reported missing, which leaves the pixel part of the verdict `not_run`.
 */
export function baselineAction(input: { explicit: unknown; exists: boolean }): BaselineAction {
  if (input.explicit === true) return 'set';
  return input.exists ? 'keep' : 'missing';
}

// ---------------------------------------------------------------------------------------------------------- rubric

export interface RubricCriterion {
  id: string;
  label: string;
  /** Relative weight, > 0. */
  weight: number;
  /** Optional floor on this criterion's own score (0-10): below it the rubric fails whatever the total. */
  min?: number;
}
export interface Rubric { criteria: RubricCriterion[]; passScore: number }

export const DEFAULT_RUBRIC: Rubric = {
  passScore: DEFAULT_VISION_PASS_SCORE,
  criteria: [
    { id: 'layout', label: 'Layout is intact: nothing overlaps, is clipped or overflows the screen, spacing is even', weight: 3, min: 4 },
    { id: 'legibility', label: 'Text is readable: sufficient contrast, size and no truncation that hides meaning', weight: 3, min: 4 },
    { id: 'consistency', label: 'Controls, colours and typography look consistent with each other', weight: 2 },
    { id: 'state', label: 'The page shows a normal loaded state: no error banner, blank area, broken image or placeholder text', weight: 3, min: 4 },
  ],
};

const CRITERION_ID = /^[a-z][a-z0-9_-]{0,31}$/;

/** Validates a caller-supplied rubric; returns the problems (empty = valid). Unknown keys are refused, not ignored. */
export function rubricProblems(raw: unknown): string[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return ['rubric must be an object {criteria, pass_score?}.'];
  const input = raw as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of Object.keys(input)) if (key !== 'criteria' && key !== 'pass_score') problems.push(`unknown rubric field: ${key}.`);
  if (input.pass_score !== undefined && !(typeof input.pass_score === 'number' && input.pass_score >= 0 && input.pass_score <= 100)) {
    problems.push('pass_score must be a number 0-100.');
  }
  const criteria = input.criteria;
  if (!Array.isArray(criteria) || criteria.length < 1 || criteria.length > 12) return [...problems, 'criteria must be 1-12 items.'];
  const seen = new Set<string>();
  criteria.forEach((item, index) => {
    const at = `criteria[${index}]`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) { problems.push(`${at} must be an object.`); return; }
    const c = item as Record<string, unknown>;
    for (const key of Object.keys(c)) if (!['id', 'label', 'weight', 'min'].includes(key)) problems.push(`${at}: unknown field ${key}.`);
    if (typeof c.id !== 'string' || !CRITERION_ID.test(c.id)) problems.push(`${at}.id must match ${CRITERION_ID.source}.`);
    else if (seen.has(c.id)) problems.push(`${at}.id "${c.id}" is repeated.`);
    else seen.add(c.id);
    if (typeof c.label !== 'string' || c.label.trim() === '' || c.label.length > 300) problems.push(`${at}.label must be 1-300 characters.`);
    if (typeof c.weight !== 'number' || !Number.isFinite(c.weight) || c.weight <= 0 || c.weight > 100) problems.push(`${at}.weight must be a number above 0 up to 100.`);
    if (c.min !== undefined && !(typeof c.min === 'number' && c.min >= 0 && c.min <= 10)) problems.push(`${at}.min must be a number 0-10.`);
  });
  return problems;
}

/** The rubric from caller input (snake_case pass_score); throws a RangeError listing every problem. */
export function parseRubric(raw: unknown): Rubric {
  const problems = rubricProblems(raw);
  if (problems.length > 0) throw new RangeError(problems.join(' '));
  const input = raw as { criteria: RubricCriterion[]; pass_score?: number };
  return {
    passScore: input.pass_score ?? DEFAULT_VISION_PASS_SCORE,
    criteria: input.criteria.map((c) => ({ id: c.id, label: c.label.trim(), weight: c.weight, ...(c.min !== undefined ? { min: c.min } : {}) })),
  };
}

export interface RubricScore {
  /** Weighted mean of the criteria scores scaled to 0-100, one decimal; every missing criterion counts as 0. */
  total: number;
  pass: boolean;
  /** Criteria the answer did not score (or scored with a value outside 0-10): they count as 0 and fail the rubric. */
  missing: string[];
  /** Criteria under their own floor. */
  belowMin: string[];
  scores: Record<string, number>;
}

/**
 * Aggregates per-criterion scores (0-10) under the rubric. A criterion the answer left out, or scored with anything but
 * a finite number in 0-10, is `missing`: it counts as 0 and the rubric cannot pass. Extra ids in the answer are ignored.
 */
export function scoreRubric(rubric: Rubric, answer: Record<string, unknown>): RubricScore {
  let sum = 0;
  let weights = 0;
  const missing: string[] = [];
  const belowMin: string[] = [];
  const scores: Record<string, number> = {};
  for (const criterion of rubric.criteria) {
    const raw = Object.prototype.hasOwnProperty.call(answer, criterion.id) ? answer[criterion.id] : undefined;
    const valid = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 10;
    const score = valid ? raw : 0;
    if (!valid) missing.push(criterion.id);
    else if (criterion.min !== undefined && score < criterion.min) belowMin.push(criterion.id);
    scores[criterion.id] = score;
    sum += score * criterion.weight;
    weights += criterion.weight;
  }
  const exact = weights > 0 ? (sum / weights) * 10 : 0;
  // The pass test uses the unrounded mean (rounding must not lift 69.96 to a pass); the tolerance only absorbs float noise.
  const pass = missing.length === 0 && belowMin.length === 0 && exact >= rubric.passScore - 1e-9;
  return { total: Math.round(exact * 10) / 10, pass, missing, belowMin, scores };
}

// ---------------------------------------------------------------------------------------------------------- axe

export const IMPACTS = ['minor', 'moderate', 'serious', 'critical'] as const;
export type Impact = (typeof IMPACTS)[number];
/** Only these impacts fail a check (an allowlist: an impact axe adds later does not fail anything by accident). */
const BLOCKING_IMPACTS: readonly Impact[] = ['serious', 'critical'];

export interface AxeViolationInput { id?: unknown; impact?: unknown; help?: unknown; nodes?: unknown }
export interface AxeViolation { id: string; impact: Impact; help: string; nodes: number }
export interface AxeSummary {
  total: number;
  counts: Record<Impact, number>;
  /** The highest impact seen, null when there is no violation. */
  worst: Impact | null;
  blocking: boolean;
  /** Violations ranked by impact (critical first), then by affected nodes, at most `limit`. */
  top: AxeViolation[];
}

const rankOf = (impact: Impact): number => IMPACTS.indexOf(impact);

/**
 * Summarises axe-core `violations`. A missing or unknown impact is read as `moderate` (reported, never blocking and
 * never silently dropped); `nodes` may be an array (axe's own shape) or a count.
 */
export function summariseAxe(violations: readonly AxeViolationInput[] | null | undefined, limit = 10): AxeSummary {
  const list: AxeViolation[] = (violations ?? []).map((v) => ({
    id: typeof v.id === 'string' && v.id !== '' ? v.id.slice(0, 80) : 'unknown',
    impact: IMPACTS.includes(v.impact as Impact) ? (v.impact as Impact) : 'moderate',
    help: typeof v.help === 'string' ? v.help.slice(0, 200) : '',
    nodes: Array.isArray(v.nodes) ? v.nodes.length : typeof v.nodes === 'number' && v.nodes >= 0 ? Math.floor(v.nodes) : 0,
  }));
  const counts: Record<Impact, number> = { minor: 0, moderate: 0, serious: 0, critical: 0 };
  for (const violation of list) counts[violation.impact] += 1;
  const top = [...list].sort((x, y) => rankOf(y.impact) - rankOf(x.impact) || y.nodes - x.nodes || x.id.localeCompare(y.id)).slice(0, limit);
  const worst = top[0]?.impact ?? null;
  return { total: list.length, counts, worst, blocking: BLOCKING_IMPACTS.some((impact) => counts[impact] > 0), top };
}

// ---------------------------------------------------------------------------------------------------------- web vitals

export type Rating = 'good' | 'needs-improvement' | 'poor' | 'not_measured';
export interface VitalsInput { lcp?: unknown; cls?: unknown; inp?: unknown }
/** web.dev thresholds: [good upper bound, poor lower bound]; LCP and INP in milliseconds, CLS unitless. */
export const VITAL_LIMITS = { lcp: [2500, 4000], cls: [0.1, 0.25], inp: [200, 500] } as const;
export type VitalName = keyof typeof VITAL_LIMITS;

/** good when value <= good bound, poor when value > poor bound, needs-improvement between; no number = not_measured. */
export function rateVital(name: VitalName, value: unknown): Rating {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'not_measured';
  const [good, poor] = VITAL_LIMITS[name];
  if (value <= good) return 'good';
  return value > poor ? 'poor' : 'needs-improvement';
}

export interface VitalsSummary {
  ratings: Record<VitalName, Rating>;
  values: Record<VitalName, number | null>;
  /** Worst rating of the measured ones; not_measured when none was measured. */
  overall: Rating;
}

const RATING_ORDER: Rating[] = ['good', 'needs-improvement', 'poor'];

export function summariseVitals(input: VitalsInput | null | undefined): VitalsSummary {
  const names = Object.keys(VITAL_LIMITS) as VitalName[];
  const ratings = {} as Record<VitalName, Rating>;
  const values = {} as Record<VitalName, number | null>;
  for (const name of names) {
    const raw = input?.[name];
    ratings[name] = rateVital(name, raw);
    values[name] = ratings[name] === 'not_measured' ? null : (raw as number);
  }
  const measured = names.map((name) => ratings[name]).filter((rating) => rating !== 'not_measured');
  const overall = measured.length === 0 ? 'not_measured' : measured.reduce((worst, r) => (RATING_ORDER.indexOf(r) > RATING_ORDER.indexOf(worst) ? r : worst));
  return { ratings, values, overall };
}

// ---------------------------------------------------------------------------------------------------------- verdict

export type PartStatus = 'pass' | 'fail' | 'not_run';
export type Verdict = 'pass' | 'fail' | 'incomplete';
export interface VerdictParts { pixel: PartStatus; vision: PartStatus; axe: PartStatus; vitals: PartStatus }
export interface VerdictInput {
  /** Changed-pixel ratio against the baseline; null = no comparison was made (no baseline, stale baseline). */
  pixelRatio: number | null;
  pixelMaxRatio?: number;
  /** Vision total 0-100; null = vision did not run (no key, budget, unreadable answer): never a pass. */
  visionScore: number | null;
  /** The rubric's own verdict when it ran (floors and missing criteria included); defaults to total >= visionPassScore. */
  visionPass?: boolean;
  visionPassScore?: number;
  axe: AxeSummary | null;
  vitals: VitalsSummary | null;
}
export interface VerdictResult { verdict: Verdict; parts: VerdictParts; reasons: string[] }

/**
 * One shot's verdict. FAIL when (pixel ratio over the threshold AND vision below its pass score), or any serious or
 * critical axe violation, or any poor vital. PASS only when all four parts ran and none failed, except that a pixel
 * regression the vision part judged fine passes (an intended change; the reason says to update the baseline).
 * Otherwise INCOMPLETE (a part did not run, or vision is below its pass score with no pixel regression): not a pass,
 * a person looks. A part that did not run is never read as a pass.
 */
export function combineVerdict(input: VerdictInput): VerdictResult {
  const maxRatio = input.pixelMaxRatio ?? DEFAULT_PIXEL_MAX_RATIO;
  const passScore = input.visionPassScore ?? DEFAULT_VISION_PASS_SCORE;
  const ratio = input.pixelRatio;
  const pixel: PartStatus = ratio === null || !Number.isFinite(ratio) ? 'not_run' : pixelExceeds(ratio, maxRatio) ? 'fail' : 'pass';
  const vision: PartStatus = input.visionScore === null || !Number.isFinite(input.visionScore) ? 'not_run' : (input.visionPass ?? input.visionScore >= passScore) ? 'pass' : 'fail';
  const axe: PartStatus = input.axe === null ? 'not_run' : input.axe.blocking ? 'fail' : 'pass';
  const vitals: PartStatus = input.vitals === null || input.vitals.overall === 'not_measured' ? 'not_run' : input.vitals.overall === 'poor' ? 'fail' : 'pass';
  const parts: VerdictParts = { pixel, vision, axe, vitals };
  const reasons: string[] = [];
  if (pixel === 'fail' && vision === 'fail') reasons.push('pixel regression and vision below the pass score');
  if (axe === 'fail') reasons.push(`serious or critical accessibility violation (worst: ${input.axe?.worst})`);
  if (vitals === 'fail') reasons.push('a Web Vital is poor');
  if (reasons.length > 0) return { verdict: 'fail', parts, reasons };
  for (const [name, status] of Object.entries(parts)) if (status === 'not_run') reasons.push(`${name} did not run`);
  if (pixel === 'fail' && vision === 'pass') reasons.push('pixel change judged fine by vision: update the baseline if intended');
  if (vision === 'fail') reasons.push('vision below the pass score without a pixel regression: needs a person');
  const done = Object.values(parts).every((status) => status !== 'not_run');
  return { verdict: done && vision !== 'fail' ? 'pass' : 'incomplete', parts, reasons };
}

/** The run's verdict from its shots: any fail wins, then any incomplete; no shot at all is incomplete. */
export function worstVerdict(verdicts: readonly Verdict[]): Verdict {
  if (verdicts.length === 0) return 'incomplete';
  if (verdicts.includes('fail')) return 'fail';
  return verdicts.includes('incomplete') ? 'incomplete' : 'pass';
}
