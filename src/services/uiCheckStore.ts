import { forbidden, invalid, notFound } from '../env';
import { parseRequestCode } from '../shared';
import { hubVision, type VisionFn } from '../ai/uiVision';
import type { Ctx } from './context';
import {
  DEFAULT_PIXEL_MAX_RATIO, DEFAULT_RUBRIC, SCHEMES, VIEWPORTS, combineVerdict, isScheme, isViewport, parseRubric, pngInfo,
  scoreRubric, summariseAxe, summariseVitals, worstVerdict,
  type AxeSummary, type Rubric, type Scheme, type Verdict, type VerdictParts, type ViewportName, type VitalsSummary,
} from './uiCheck';

/**
 * UI check records (RT-1050 slice E, ADR 0137): the hub side of scripts/ui-check/run.mjs. The runner captures and
 * measures in a real browser; the hub stores the screenshots, scores them with AI vision, applies the verdict rules of
 * ./uiCheck and keeps the baselines. The hub never trusts a runner's verdict, only its measurements.
 */

/** A PNG larger than this is refused (a 1440x900 page is far below it; the model also limits image size). */
export const MAX_PNG_BYTES = 3 * 1024 * 1024;
const MAX_SHOTS = Object.keys(VIEWPORTS).length * SCHEMES.length;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

const isStaff = (ctx: Ctx): boolean => ctx.actor.kind === 'owner' || ctx.actor.kind === 'agent';
function requireStaff(ctx: Ctx): void {
  if (!isStaff(ctx)) throw forbidden();
}

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function nameOf(value: unknown, label: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!NAME_RE.test(name)) throw invalid(`${label} must be 1-64 characters: letters, digits, dot, underscore, hyphen.`);
  return name;
}

async function projectOf(ctx: Ctx, value: unknown): Promise<string> {
  const id = typeof value === 'string' ? value.trim() : '';
  if (id === '') throw invalid('project is required.');
  const row = await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(id).first();
  if (!row) throw invalid(`Unknown project: ${id}.`);
  return id;
}

function slotOf(input: Record<string, unknown>): { viewport: ViewportName; scheme: Scheme } {
  if (!isViewport(input.viewport)) throw invalid('viewport must be mobile, tablet or desktop.');
  if (!isScheme(input.scheme)) throw invalid('scheme must be light or dark.');
  return { viewport: input.viewport, scheme: input.scheme };
}

export interface DecodedPng { bytes: Uint8Array; sha256: string; width: number; height: number }

/** Decodes and checks a base64 PNG: size cap, PNG signature and header; the hash is computed here, never taken from the caller. */
export async function decodePng(raw: unknown, label = 'png_base64'): Promise<DecodedPng> {
  if (typeof raw !== 'string' || raw === '') throw invalid(`${label} must be a base64 PNG.`);
  if (raw.length > Math.ceil((MAX_PNG_BYTES * 4) / 3) + 8) throw invalid(`${label} is larger than ${MAX_PNG_BYTES} bytes.`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 !== 0) throw invalid(`${label} is not valid base64.`);
  const binary = atob(raw);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const info = pngInfo(bytes);
  if (!info) throw invalid(`${label} is not a PNG image.`);
  return { bytes, sha256: await sha256Hex(bytes), ...info };
}

const toBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

/** Origin and path only: a query string or fragment may carry a token and is never stored. */
function cleanUrl(value: unknown): string {
  let url: URL;
  try {
    url = new URL(typeof value === 'string' ? value.trim() : '');
  } catch {
    throw invalid('url must be an absolute http(s) URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw invalid('url must be an http(s) URL.');
  return `${url.origin}${url.pathname}`;
}

// ---------------------------------------------------------------------------------------------------------- baselines

interface BaselineRow {
  project_id: string; page: string; viewport: ViewportName; scheme: Scheme; r2_key: string; sha256: string;
  width: number; height: number; reason: string; updated_by: string; updated_at: string;
}
const BASELINE_COLUMNS = 'project_id, page, viewport, scheme, r2_key, sha256, width, height, reason, updated_by, updated_at';
const baselineMeta = (row: BaselineRow) => ({
  project: row.project_id, page: row.page, viewport: row.viewport, scheme: row.scheme, sha256: row.sha256,
  width: row.width, height: row.height, reason: row.reason, updated_by: row.updated_by, updated_at: row.updated_at,
});

/** The stored baseline for one slot, or null. */
async function findBaseline(ctx: Ctx, project: string, page: string, viewport: string, scheme: string): Promise<BaselineRow | null> {
  return ctx.env.DB.prepare(`SELECT ${BASELINE_COLUMNS} FROM ui_baselines WHERE project_id = ? AND page = ? AND viewport = ? AND scheme = ?`)
    .bind(project, page, viewport, scheme).first<BaselineRow>();
}

/** Read: one baseline (with its image on request) or every baseline of a page. Open to the team. */
export async function getUiBaseline(ctx: Ctx, input: Record<string, unknown>) {
  if (ctx.actor.kind === 'partner' || ctx.actor.kind === 'viewer') throw forbidden();
  const project = await projectOf(ctx, input.project);
  const page = nameOf(input.page, 'page');
  const hasSlot = input.viewport !== undefined || input.scheme !== undefined;
  if (!hasSlot) {
    if (input.include_image === true) throw invalid('include_image needs both viewport and scheme.');
    const { results } = await ctx.env.DB.prepare(`SELECT ${BASELINE_COLUMNS} FROM ui_baselines WHERE project_id = ? AND page = ? ORDER BY viewport, scheme`)
      .bind(project, page).all<BaselineRow>();
    return { baselines: results.map(baselineMeta) };
  }
  const { viewport, scheme } = slotOf(input);
  const row = await findBaseline(ctx, project, page, viewport, scheme);
  if (!row) return { exists: false as const };
  if (input.include_image !== true) return { exists: true as const, ...baselineMeta(row) };
  const object = await ctx.env.FILES.get(row.r2_key);
  if (!object) throw notFound(`The baseline image ${row.r2_key} is missing from storage; set the baseline again.`);
  return { exists: true as const, ...baselineMeta(row), png_base64: toBase64(new Uint8Array(await object.arrayBuffer())) };
}

/**
 * Replace the baseline of one slot. Owner or agent only, and always an explicit call with a reason: a run never changes
 * a baseline by itself.
 */
export async function setUiBaseline(ctx: Ctx, input: Record<string, unknown>) {
  requireStaff(ctx);
  const project = await projectOf(ctx, input.project);
  const page = nameOf(input.page, 'page');
  const { viewport, scheme } = slotOf(input);
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 5 || reason.length > 300) throw invalid('reason must be 5-300 characters: why the baseline changes.');
  const png = await decodePng(input.png_base64);
  const previous = await findBaseline(ctx, project, page, viewport, scheme);
  const key = `ui-baselines/${project}/${page}/${viewport}-${scheme}-${png.sha256.slice(0, 12)}.png`;
  const now = new Date().toISOString();
  await ctx.env.FILES.put(key, png.bytes.buffer.slice(png.bytes.byteOffset, png.bytes.byteOffset + png.bytes.byteLength) as ArrayBuffer, { httpMetadata: { contentType: 'image/png' } });
  const res = await ctx.env.DB.prepare(
    `INSERT INTO ui_baselines (${BASELINE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ` +
    'ON CONFLICT (project_id, page, viewport, scheme) DO UPDATE SET r2_key = excluded.r2_key, sha256 = excluded.sha256, width = excluded.width, ' +
    'height = excluded.height, reason = excluded.reason, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
  ).bind(project, page, viewport, scheme, key, png.sha256, png.width, png.height, reason, ctx.actor.name, now).run();
  if (Number(res.meta?.changes ?? 0) === 0) {
    if (!previous || previous.r2_key !== key) await ctx.env.FILES.delete(key);
    throw new Error('ui_baselines upsert changed no row.');
  }
  if (previous && previous.r2_key !== key) {
    try {
      await ctx.env.FILES.delete(previous.r2_key);
    } catch (error) {
      console.warn(JSON.stringify({ event: 'ui_baseline_old_image_not_deleted', key: previous.r2_key, error: String(error) }));
    }
  }
  return { set: true, replaced: previous !== null, project, page, viewport, scheme, sha256: png.sha256, width: png.width, height: png.height };
}

// ---------------------------------------------------------------------------------------------------------- runs

interface ShotInput {
  viewport: ViewportName; scheme: Scheme; png: DecodedPng | null; diffRatio: number | null; baselineSha: string | null;
  axe: AxeSummary | null; vitals: VitalsSummary | null; error: string | null;
}

function shotOf(raw: unknown, index: number): Promise<ShotInput> | ShotInput {
  const input = record(raw);
  const at = `shots[${index}]`;
  const { viewport, scheme } = slotOf(input);
  let diffRatio: number | null = null;
  if (input.diff_ratio !== undefined && input.diff_ratio !== null) {
    if (typeof input.diff_ratio !== 'number' || !(input.diff_ratio >= 0 && input.diff_ratio <= 1)) throw invalid(`${at}.diff_ratio must be a number 0-1.`);
    diffRatio = input.diff_ratio;
  }
  const baselineSha = typeof input.baseline_sha256 === 'string' && SHA_RE.test(input.baseline_sha256) ? input.baseline_sha256 : null;
  let axe: AxeSummary | null = null;
  if (input.axe !== undefined && input.axe !== null) {
    const violations = record(input.axe).violations;
    if (!Array.isArray(violations) || violations.length > 300) throw invalid(`${at}.axe.violations must be an array of at most 300.`);
    axe = summariseAxe(violations as Record<string, unknown>[]);
  }
  const vitals = input.vitals === undefined || input.vitals === null ? null : summariseVitals(record(input.vitals));
  const error = typeof input.error === 'string' && input.error !== '' ? input.error.slice(0, 300) : null;
  const finish = (png: DecodedPng | null): ShotInput => ({ viewport, scheme, png, diffRatio, baselineSha, axe, vitals, error });
  return input.png_base64 === undefined || input.png_base64 === null ? finish(null) : decodePng(input.png_base64, `${at}.png_base64`).then(finish);
}

export interface ShotReport {
  viewport: ViewportName; scheme: Scheme; verdict: Verdict; parts: VerdictParts; reasons: string[];
  sha256: string | null; r2_key: string | null; diff_ratio: number | null; pixel_note: string | null;
  vision: { total: number; summary: string; missing: string[]; below_min: string[]; scores: Record<string, number> } | { not_run: string } ;
  axe: AxeSummary | null; vitals: VitalsSummary | null; error: string | null;
}

export interface RecordedRun { id: number; verdict: Verdict; shots: number; vision_cost_usd: number; reasons: string[]; report: { shots: ShotReport[] } }

/**
 * Record one UI check run. For every shot: the pixel ratio counts only when the runner diffed against the baseline the
 * hub still holds (its sha) or the PNG is byte-identical to it; vision scores the PNG against the rubric; axe and
 * vitals are summarised here; then the shared verdict rules apply. A run passes only with the full matrix (3 viewports
 * x 2 schemes) and every part run. Owner or agent only (a cloud pass is an agent).
 */
export async function recordUiCheck(ctx: Ctx, input: Record<string, unknown>, vision: VisionFn = hubVision(ctx.env)): Promise<RecordedRun> {
  requireStaff(ctx);
  const project = await projectOf(ctx, input.project);
  const name = nameOf(input.name, 'name');
  const url = cleanUrl(input.url);
  let requestId: number | null = null;
  if (input.request !== undefined && input.request !== null && input.request !== '') {
    requestId = parseRequestCode(String(input.request));
    if (requestId === null) throw invalid('request must be a request code such as RT-0012.');
    if (!(await ctx.env.DB.prepare('SELECT id FROM requests WHERE id = ?').bind(requestId).first())) throw invalid(`Unknown request: ${String(input.request)}.`);
  }
  let rubric: Rubric = DEFAULT_RUBRIC;
  if (input.rubric !== undefined && input.rubric !== null) {
    try {
      rubric = parseRubric(input.rubric);
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : 'rubric is invalid.');
    }
  }
  const maxRatio = input.pixel_max_ratio === undefined ? DEFAULT_PIXEL_MAX_RATIO : Number(input.pixel_max_ratio);
  if (!(maxRatio >= 0 && maxRatio <= 1)) throw invalid('pixel_max_ratio must be a number 0-1.');
  if (!Array.isArray(input.shots) || input.shots.length < 1 || input.shots.length > MAX_SHOTS) throw invalid(`shots must be 1-${MAX_SHOTS} items.`);
  const shots = await Promise.all(input.shots.map((raw, index) => shotOf(raw, index)));
  const slots = new Set(shots.map((s) => `${s.viewport}/${s.scheme}`));
  if (slots.size !== shots.length) throw invalid('Each viewport x scheme may appear once.');

  const reports: ShotReport[] = [];
  let cost = 0;
  const prefix = `ui-checks/${project}/${crypto.randomUUID()}`;
  const stored: string[] = [];
  try {
    for (const shot of shots) {
      const baseline = await findBaseline(ctx, project, name, shot.viewport, shot.scheme);
      let pixelRatio: number | null = null;
      let pixelNote: string | null = null;
      if (!baseline) pixelNote = 'no baseline stored';
      else if (shot.png && shot.png.sha256 === baseline.sha256) pixelRatio = 0;
      else if (shot.diffRatio === null || shot.baselineSha === null) pixelNote = 'runner sent no diff against the baseline';
      else if (shot.baselineSha !== baseline.sha256) pixelNote = 'runner diffed against a baseline that has since changed';
      else pixelRatio = shot.diffRatio;

      let visionScore: number | null = null;
      let visionPass: boolean | undefined;
      let visionReport: ShotReport['vision'] = { not_run: shot.png ? 'not run' : 'no image sent' };
      if (shot.png) {
        const outcome = await vision({ imageBase64: toBase64(shot.png.bytes), rubric, page: name, viewport: shot.viewport, scheme: shot.scheme });
        cost += outcome.costUsd;
        if (outcome.ok) {
          const scored = scoreRubric(rubric, outcome.scores);
          visionScore = scored.total;
          visionPass = scored.pass;
          visionReport = { total: scored.total, summary: outcome.summary, missing: scored.missing, below_min: scored.belowMin, scores: scored.scores };
        } else {
          visionReport = { not_run: `${outcome.reason}: ${outcome.detail}`.slice(0, 300) };
        }
      }
      const combined = combineVerdict({
        pixelRatio, pixelMaxRatio: maxRatio, visionScore, ...(visionPass === undefined ? {} : { visionPass }), visionPassScore: rubric.passScore,
        axe: shot.error ? null : shot.axe, vitals: shot.error ? null : shot.vitals,
      });
      let r2Key: string | null = null;
      if (shot.png) {
        r2Key = `${prefix}/${shot.viewport}-${shot.scheme}.png`;
        const { bytes } = shot.png;
        await ctx.env.FILES.put(r2Key, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, { httpMetadata: { contentType: 'image/png' } });
        stored.push(r2Key);
      }
      reports.push({
        viewport: shot.viewport, scheme: shot.scheme, verdict: combined.verdict, parts: combined.parts,
        reasons: [...combined.reasons, ...(shot.error ? [`runner error: ${shot.error}`] : [])], sha256: shot.png?.sha256 ?? null, r2_key: r2Key,
        diff_ratio: pixelRatio, pixel_note: pixelNote, vision: visionReport, axe: shot.axe, vitals: shot.vitals, error: shot.error,
      });
    }
    const reasons: string[] = [];
    let verdict = worstVerdict(reports.map((r) => r.verdict));
    if (verdict === 'pass' && slots.size < MAX_SHOTS) {
      verdict = 'incomplete';
      reasons.push(`partial matrix: ${slots.size} of ${MAX_SHOTS} viewport x scheme combinations`);
    }
    const parts = Object.fromEntries((['pixel', 'vision', 'axe', 'vitals'] as const).map((part) => [part, partOf(reports.map((r) => r.parts[part]))]));
    const report = { rubric_pass_score: rubric.passScore, pixel_max_ratio: maxRatio, baseline_updated: input.baseline_updated === true, shots: reports };
    const res = await ctx.env.DB.prepare(
      'INSERT INTO ui_check_runs (project_id, name, url, request_id, verdict, parts, shots, vision_cost_usd, report, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(project, name, url, requestId, verdict, JSON.stringify(parts), reports.length, cost, JSON.stringify(report), ctx.actor.name, new Date().toISOString()).run();
    const id = Number(res.meta?.last_row_id ?? 0);
    if (Number(res.meta?.changes ?? 0) === 0 || id === 0) throw new Error('ui_check_runs insert changed no row.');
    return { id, verdict, shots: reports.length, vision_cost_usd: cost, reasons: [...reasons, ...reports.flatMap((r) => r.reasons)].slice(0, 20), report };
  } catch (error) {
    // The row is the source of truth: stored images without a row would be orphans nobody can reach.
    const gone = await Promise.allSettled(stored.map((key) => ctx.env.FILES.delete(key)));
    for (const result of gone) if (result.status === 'rejected') console.warn(JSON.stringify({ event: 'ui_check_orphan_image', error: String(result.reason) }));
    throw error;
  }
}


/** A run-level part: fail if any shot failed, not_run if any did not run, else pass. */
function partOf(statuses: readonly string[]): string {
  if (statuses.includes('fail')) return 'fail';
  return statuses.includes('not_run') ? 'not_run' : 'pass';
}

interface RunRow {
  id: number; project_id: string; name: string; url: string; request_id: number | null; verdict: Verdict; parts: string;
  shots: number; vision_cost_usd: number; report: string; actor: string; created_at: string;
}
const RUN_COLUMNS = 'id, project_id, name, url, request_id, verdict, parts, shots, vision_cost_usd, report, actor, created_at';

function parseStored(text: string, id: number): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    console.error(JSON.stringify({ event: 'ui_check_run_unreadable', id, error: String(error) }));
    return null;
  }
}

/** Read runs: one by id (with its full report) or the latest of a project. Open to the team (not the partner). */
export async function listUiChecks(ctx: Ctx, input: Record<string, unknown>) {
  if (ctx.actor.kind === 'partner' || ctx.actor.kind === 'viewer') throw forbidden();
  const hasId = input.id !== undefined && input.id !== null && input.id !== '';
  const hasProject = input.project !== undefined && input.project !== null && input.project !== '';
  if (hasId === hasProject) throw invalid('Give exactly one of project or id.');
  if (hasId) {
    const id = Number(input.id);
    if (!Number.isInteger(id) || id < 1) throw invalid('id must be a positive integer.');
    const row = await ctx.env.DB.prepare(`SELECT ${RUN_COLUMNS} FROM ui_check_runs WHERE id = ?`).bind(id).first<RunRow>();
    if (!row) throw notFound(`No UI check run ${id}.`);
    return { runs: [{ ...summaryOf(row), report: parseStored(row.report, row.id) }] };
  }
  const project = await projectOf(ctx, input.project);
  const limit = input.limit === undefined ? 20 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit must be an integer 1-100.');
  const { results } = await ctx.env.DB.prepare(`SELECT ${RUN_COLUMNS} FROM ui_check_runs WHERE project_id = ? ORDER BY id DESC LIMIT ?`)
    .bind(project, limit).all<RunRow>();
  return { runs: results.map(summaryOf) };
}

const summaryOf = (row: RunRow) => ({
  id: row.id, project: row.project_id, name: row.name, url: row.url, request_id: row.request_id, verdict: row.verdict,
  parts: parseStored(row.parts, row.id), shots: row.shots, vision_cost_usd: row.vision_cost_usd, actor: row.actor, created_at: row.created_at,
});
