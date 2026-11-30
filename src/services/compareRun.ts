import { forbidden, invalid, notFound, type Env } from '../env';
import { requestCode } from '../shared';
import { isStaff, type Ctx } from './context';
import { getSetting } from './settings';

/**
 * Compare mode (RT-1538, Orca F4, ADR 0166). An opted-in request runs the same brief on 2-3 model variants, each in its
 * own worktree on the iMac watcher (agent/compare.py); the watcher reports each variant's tests, diff size, cost and time
 * and the hub picks the winner by the rubric: tests green, then the smallest diff, then the lowest cost (then the fastest,
 * then the name, so the pick never depends on order). A failed or timed-out variant ranks last and never blocks the rest.
 * Every outcome becomes a row of the model-value ledger (~/.claude/docs/model-value-ledger.md, written by the watcher).
 * The watcher also names the variant the current routing would have used (`baseline`); the row then says whether the
 * compare won against it (green and cheaper, ADR 0166), so the keep-or-remove check reads the ledger alone.
 *
 * Behind the setting `orca_f4_enabled`, default off:
 *   {"enabled": true, "until": "<ISO>", "daily_cap": 1, "requests": {"RT-1538": ["opus/high", "sonnet/medium"]}}
 * Only the owner or the hub AI writes it, so a request is compared only when one of them asked (risk floor included).
 * No row, unreadable JSON, enabled not true or a past `until` = off: list_requests carries no `compare` hint and the
 * watcher starts one session exactly as before. `daily_cap` (default 1, at most 3) stays 1 until the ledger shows a win.
 */
export const F4_SETTING = 'orca_f4_enabled';
export const MIN_VARIANTS = 2;
export const MAX_VARIANTS = 3;
export const DEFAULT_DAILY_CAP = 1;
export const MAX_DAILY_CAP = 3;
const MODELS = new Set(['sonnet', 'opus']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const VARIANT = /^([a-z]+)\/([a-z]+)$/;
const RUBRIC = 'tests green, smallest diff, lowest cost';

export interface CompareConfig { until: string; dailyCap: number; requests: Map<number, string[]> }
export interface CompareHint { variants: string[]; daily_cap: number; until: string }
export interface VariantResult { variant: string; testsGreen: boolean; diffLines: number; costUsd: number; seconds: number; failed?: string }
/** Compare won against the routing pick (yes), did not (no), or cannot be judged (n/a: pick not compared, cost unknown). */
export type F4Win = 'yes' | 'no' | 'n/a';

/** 2-3 distinct `model/effort` pairs the watcher can run; anything else (one, four, unknown, duplicate) is no compare. */
export function parseVariants(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = raw.map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''));
  const valid = out.every((v) => {
    const m = VARIANT.exec(v);
    return m !== null && MODELS.has(m[1] ?? '') && EFFORTS.has(m[2] ?? '');
  });
  if (!valid || new Set(out).size !== out.length || out.length < MIN_VARIANTS || out.length > MAX_VARIANTS) return [];
  return out;
}

const requestIdOf = (key: string): number => Number(key.replace(/^RT-/i, ''));

/** The flag with its opted-in requests, or null while off (the default). */
export async function f4Config(env: Env, now: number = Date.now()): Promise<CompareConfig | null> {
  const raw = await getSetting(env, F4_SETTING);
  if (!raw) return null;
  let value: { enabled?: unknown; until?: unknown; daily_cap?: unknown; requests?: unknown } | null;
  try {
    value = JSON.parse(raw) as typeof value;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'orca_f4_setting_unreadable', error: String(error) }));
    return null;
  }
  const until = typeof value?.until === 'string' ? Date.parse(value.until) : Number.NaN;
  if (value?.enabled !== true || !Number.isFinite(until) || until <= now) return null;
  const cap = Number(value.daily_cap ?? DEFAULT_DAILY_CAP);
  const dailyCap = Number.isFinite(cap) ? Math.min(MAX_DAILY_CAP, Math.max(1, Math.floor(cap))) : DEFAULT_DAILY_CAP;
  const requests = new Map<number, string[]>();
  const listed = value.requests && typeof value.requests === 'object' ? (value.requests as Record<string, unknown>) : {};
  for (const [key, variants] of Object.entries(listed)) {
    const id = requestIdOf(key);
    const parsed = parseVariants(variants);
    if (Number.isInteger(id) && id > 0 && parsed.length) requests.set(id, parsed);
    else console.warn(JSON.stringify({ event: 'orca_f4_request_ignored', request: key }));
  }
  return { until: value.until as string, dailyCap, requests };
}

/** list_requests for staff: the `compare` hint on each opted-in request while the flag is on; untouched otherwise. */
export async function withCompare<T extends { id: number }>(ctx: Ctx, list: T[], now = Date.now()): Promise<Array<T & { compare?: CompareHint }>> {
  if (!isStaff(ctx) || list.length === 0) return list;
  const config = await f4Config(ctx.env, now);
  if (!config || config.requests.size === 0) return list;
  return list.map((r) => {
    const variants = config.requests.get(r.id);
    return variants ? { ...r, compare: { variants, daily_cap: config.dailyCap, until: config.until } } : r;
  });
}

/** Sort key of the rubric: lower is better. A green run that changed nothing did not do the task. */
const rank = (r: VariantResult): number => (r.failed ? 3 : !r.testsGreen ? 2 : r.diffLines > 0 ? 0 : 1);

function compareResults(a: VariantResult, b: VariantResult): number {
  return rank(a) - rank(b) || a.diffLines - b.diffLines || a.costUsd - b.costUsd || a.seconds - b.seconds
    || a.variant.localeCompare(b.variant);
}

/** All variants best first by the rubric. */
export function rankResults(results: VariantResult[]): VariantResult[] {
  return [...results].sort(compareResults);
}

/** The winner by the rubric; a failed variant never blocks the others. */
export function pickWinner(results: VariantResult[]): VariantResult {
  const [best] = rankResults(results);
  if (!best) throw invalid('Không có biến thể nào để so sánh.');
  return best;
}

/**
 * ADR 0166 win: the winner is green and cheaper than the variant the current routing (model router or watcher tier)
 * would have used. Review defects are judged later by the reviewer, not here. A pick that was not among the variants or a
 * cost a variant did not report (0) gives no verdict rather than a false one.
 */
export function winVsRouting(ranked: VariantResult[], winner: VariantResult, baseline?: string): F4Win {
  const label = baseline?.trim().toLowerCase();
  const pick = label ? ranked.find((r) => r.variant.toLowerCase() === label) : undefined;
  if (!pick) return 'n/a';
  if (winner.failed || !winner.testsGreen || winner.variant.toLowerCase() === label) return 'no';
  if (!(winner.costUsd > 0 && pick.costUsd > 0)) return 'n/a';
  return winner.costUsd < pick.costUsd ? 'yes' : 'no';
}

const cell = (s: string): string => s.replace(/[|\r\n]+/g, '/').trim();
const minutes = (seconds: number): number => Math.round(seconds / 60);
const testsOf = (r: VariantResult): string => (r.failed ? `lỗi: ${cell(r.failed)}` : r.testsGreen ? 'xanh' : 'đỏ');

/** The comparison table posted on the request (Vietnamese, like every request comment). */
export function compareTable(ranked: VariantResult[], winner: VariantResult): string {
  const rows = ranked.map((r) =>
    `| ${cell(r.variant)} | ${testsOf(r)} | ${r.diffLines} | ${r.costUsd.toFixed(2)} | ${minutes(r.seconds)} | ${r === winner ? 'thắng' : 'thua'} |`);
  return ['| Biến thể | Test | Dòng diff | ≈$ | Phút | Kết quả |', '|---|---|---|---|---|---|', ...rows].join('\n');
}

/** One row of the model-value ledger, in its column order (Date, Repo · slice, Work type, Model/effort, Tokens, Minutes, First-pass OK, Review defects, ≈$, Notes). */
export function ledgerRow(
  date: string, project: string, code: string, ranked: VariantResult[], winner: VariantResult, baseline?: string,
): string {
  const notes = ranked.map((r) => `${cell(r.variant)}: ${testsOf(r)}, ${r.diffLines} lines, ≈$${r.costUsd.toFixed(2)}, ${minutes(r.seconds)} min`).join('; ');
  const verdict = `routing pick ${baseline ? cell(baseline) : 'unknown'}; F4 win: ${winVsRouting(ranked, winner, baseline)}`;
  const passed = winner.testsGreen && !winner.failed ? 'Yes (tests green)' : 'No (no green variant)';
  return `| ${date} | ${cell(project)} · ${code} compare | Compare mode (Orca F4), ${ranked.length} variants | ${cell(winner.variant)} | — | `
    + `${minutes(winner.seconds)} | ${passed} | — | ≈${winner.costUsd.toFixed(2)} | ${notes}; winner by rubric (${RUBRIC}); ${verdict} |`;
}

export interface RankInput { id: number; results: unknown; baseline?: unknown }
export interface RankOutput {
  code: string; winner: VariantResult; ranked: VariantResult[]; table: string; ledger_row: string;
  baseline: string | null; win: F4Win;
}

/** The routing pick as the watcher sent it; anything but a non-empty string is no pick (never a reason to lose the run). */
const baselineOf = (raw: unknown): string | undefined =>
  typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase().slice(0, 60) : undefined;

const num = (v: unknown, field: string): number => {
  const n = typeof v === 'number' ? v : Number.NaN;
  if (!Number.isFinite(n) || n < 0) throw invalid(`Kết quả biến thể không hợp lệ: ${field} phải là số không âm.`);
  return n;
};

function resultOf(raw: unknown): VariantResult {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const variant = typeof r.variant === 'string' ? r.variant.trim().slice(0, 40) : '';
  if (!variant) throw invalid('Kết quả biến thể không hợp lệ: thiếu variant.');
  const failed = typeof r.failed === 'string' && r.failed.trim() ? r.failed.trim().slice(0, 200) : undefined;
  return {
    variant, testsGreen: r.tests_green === true, diffLines: Math.round(num(r.diff_lines, 'diff_lines')),
    costUsd: num(r.cost_usd, 'cost_usd'), seconds: num(r.seconds, 'seconds'), ...(failed ? { failed } : {}),
  };
}

/**
 * report_compare: ranks a finished compare (works even after the flag expired, so no outcome is lost) and returns the
 * table and the ledger row. Staff only; writes nothing but a structured log line.
 */
export async function rankCompare(ctx: Ctx, input: RankInput, now = Date.now()): Promise<RankOutput> {
  if (!isStaff(ctx)) throw forbidden();
  if (!Array.isArray(input.results) || input.results.length === 0 || input.results.length > MAX_VARIANTS) {
    throw invalid(`Cần 1-${MAX_VARIANTS} kết quả biến thể.`);
  }
  const results = input.results.map(resultOf);
  const row = await ctx.env.DB.prepare('SELECT project_id FROM requests WHERE id = ?').bind(input.id).first<{ project_id: string }>();
  if (!row) throw notFound();
  const ranked = rankResults(results);
  const winner = pickWinner(results);
  const code = requestCode(input.id);
  const baseline = baselineOf(input.baseline);
  const win = winVsRouting(ranked, winner, baseline);
  console.info(JSON.stringify({
    event: 'compare_outcome', request: code, winner: winner.variant, green: winner.testsGreen && !winner.failed,
    baseline: baseline ?? null, win,
    variants: ranked.map((r) => ({ variant: r.variant, green: r.testsGreen, diff: r.diffLines, usd: r.costUsd, s: r.seconds, failed: r.failed ?? null })),
  }));
  return {
    code, winner, ranked, table: compareTable(ranked, winner), baseline: baseline ?? null, win,
    ledger_row: ledgerRow(new Date(now).toISOString().slice(0, 10), row.project_id, code, ranked, winner, baseline),
  };
}
