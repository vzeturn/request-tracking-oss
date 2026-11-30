import type { Env } from '../env';
import { COUNTED_KINDS } from '../shared';
import { setSetting } from './settings';
import { measuredAi, type MeasuredAi } from './measuredAi';

/**
 * The hub rolls costs up itself (RT-0391), so a figure is never older than 8 hours and never depends on a personal
 * machine being awake. A run reads what RT already holds (work_logs), writes one cost_runs row as its trail, and at
 * the first window of a Vietnamese day stores that day's 00:00 figure in cost_snapshots. The snapshot is stored rather
 * than recomputed: a work log that arrives late for an earlier day must not move the baseline a day's increase is
 * measured against. Running twice in one window changes nothing — the window is claimed in settings first.
 */

export const ROLLUP_SLOT_MS = 8 * 3600_000;
/** Vietnam is UTC+7 the whole year, so a day and a window boundary are plain arithmetic. */
const VN_OFFSET_MS = 7 * 3600_000;

const vnParts = (now: number): { day: string; hour: number; month: string } => {
  const local = new Date(now + VN_OFFSET_MS).toISOString();
  return { day: local.slice(0, 10), hour: Number(local.slice(11, 13)), month: local.slice(0, 7) };
};

/** The 8-hour window a moment belongs to, named by its Vietnamese day and start hour (00, 08 or 16). */
export const rollupSlot = (now: number): string => {
  const { day, hour } = vnParts(now);
  return `${day}T${String(Math.floor(hour / 8) * 8).padStart(2, '0')}`;
};

export interface RollupTotals { logged_vnd: number; reference_vnd: number; rows: number }

export interface RollupResult {
  ran: boolean;
  slot: string;
  month: string;
  totals: RollupTotals;
  /** True when this run also stored the day's 00:00 baseline (the first window of a Vietnamese day). */
  snapshot: boolean;
}

async function totalsFor(env: Env, month: string, org: string | null): Promise<RollupTotals> {
  const counted = COUNTED_KINDS.map((kind) => `'${kind}'`).join(', ');
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS rows,
            COALESCE(SUM(CASE WHEN w.kind IN (${counted}) THEN w.amount_vnd ELSE 0 END), 0) AS logged_vnd,
            COALESCE(SUM(CASE WHEN w.kind IN (${counted}) THEN 0 ELSE w.amount_vnd END), 0) AS reference_vnd
       FROM work_logs w JOIN projects p ON p.id = w.project_id
      WHERE w.month = ?1 AND (?2 IS NULL OR p.org = ?2)`,
  ).bind(month, org).first<RollupTotals>();
  return row ?? { logged_vnd: 0, reference_vnd: 0, rows: 0 };
}

/** Cron entry: once per 8-hour window. */
export async function runCostRollup(env: Env, now: number): Promise<RollupResult> {
  const slot = rollupSlot(now);
  const { day, month } = vnParts(now);
  const empty: RollupTotals = { logged_vnd: 0, reference_vnd: 0, rows: 0 };
  if (!(await setSetting(env, 'cost_rollup_slot', slot, new Date(now).toISOString()))) {
    return { ran: false, slot, month, totals: empty, snapshot: false };
  }
  const at = new Date(now).toISOString();
  const totals = await totalsFor(env, month, null);
  // Coding-session AI measured from transcripts (ADR 0066): its own column, never part of logged_vnd.
  // A reference figure must never cost the window its real row and 00:00 baseline: the slot lock is already taken.
  let ai: MeasuredAi | { error: string; total_vnd: 0 };
  try {
    ai = await measuredAi(env, slot, month);
  } catch (error) {
    console.error(JSON.stringify({ event: 'cost_rollup_ai_failed', slot, error: String(error) }));
    ai = { error: String(error).slice(0, 300), total_vnd: 0 };
  }
  const sources = JSON.stringify({ work_logs: totals.rows, month, read_at: at, ai_measured: ai });
  await env.DB.prepare(
    `INSERT INTO cost_runs (slot, ran_at, month, sources, logged_vnd, reference_vnd, note, ai_measured_vnd)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT (slot) DO NOTHING`,
  ).bind(slot, at, month, sources, totals.logged_vnd, totals.reference_vnd, 'Tổng hợp chi phí 8 giờ một lần', ai.total_vnd).run();

  // The first window of the day carries the baseline. Per organisation as well, so a partner's page compares its own.
  const snapshot = slot.endsWith('T00');
  if (snapshot) {
    const { results } = await env.DB.prepare('SELECT DISTINCT org FROM projects WHERE org <> \'\'').all<{ org: string }>();
    const rows = [{ org: '', totals }];
    for (const { org } of results) rows.push({ org, totals: await totalsFor(env, month, org) });
    await env.DB.batch(rows.map(({ org, totals: t }) => env.DB.prepare(
      `INSERT INTO cost_snapshots (day, org, month, logged_vnd, reference_vnd, taken_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (day, org) DO NOTHING`,
    ).bind(day, org, month, t.logged_vnd, t.reference_vnd, at)));
  }
  console.info(JSON.stringify({ event: 'cost_rollup', slot, month, ...totals, ai_measured_vnd: ai.total_vnd, snapshot }));
  return { ran: true, slot, month, totals, snapshot };
}

export interface CostBaseline { day: string; logged_vnd: number; reference_vnd: number; taken_at: string }

/** The 00:00 figure of `day` for the organisation a page shows, or null before the first rollup of that day. */
export async function costBaseline(env: Env, day: string, org: string | null): Promise<CostBaseline | null> {
  const row = await env.DB.prepare(
    'SELECT day, logged_vnd, reference_vnd, taken_at FROM cost_snapshots WHERE day = ?1 AND org = ?2',
  ).bind(day, org ?? '').first<CostBaseline>();
  return row ?? null;
}

/** The day, in Vietnam time, whose baseline a cost page compares against. */
export const baselineDay = (now: number): string => vnParts(now).day;
