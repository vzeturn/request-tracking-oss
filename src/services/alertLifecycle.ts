import type { Env } from '../env';
import { TERMINAL_STATUSES } from '../shared';
import { mergeKeyOfFingerprint } from './alertKeys';
import { getSetting, setSetting } from './settings';

/**
 * Lifecycle of product alert rows (RT-0728, ADR 0070 amendment). Every 30 minutes, from the cron job list
 * (`alert_maintenance` in ops.ts, right after the signal sweep), the hub:
 *   1. gives rows filed before RT-0728 their merge key, rebuilt from the fingerprint;
 *   2. folds active rows of one cause onto one row: same merge key (alert kind + object + tenant), never two rows that
 *      each track a different open incident request (those stay two incidents until a person settles one);
 *   3. closes active rows whose condition has not recurred: after the quiet window when the incident request is closed
 *      (`resolved`) or there is none (`quiet`), and only after the longer open window (quiet window × factor, default
 *      4 × 72 h = 12 days) while the request is still open (`quiet`).
 * A closed or folded row stops counting as active (goal metric `active_alerts_7d`, `alert_list`) but is never deleted,
 * and its request is never touched. The signal judge keeps seeing every incident whose request is open, closed row or
 * not (alertHooks.openIncidents). The next alert of that fingerprint clears the flags and goes through the intake
 * exactly as before (alertHooks.ts): the open request counts it, a closed one is reopened as a new request naming it.
 *
 * Why a quiet window and not an age cutoff: an alert that keeps firing has a fresh `last_at` and is never closed,
 * however old the row is, so a real unresolved error stays visible. Only a condition that has stopped recurring for the
 * whole window drops out. A fault some products report only once (on the change of state) can persist without new
 * alerts, so while someone still holds its request open the row waits for the longer open window. The window must stay
 * well above the gap between two readings of one condition: the signal sweep re-judges an unchanged console every
 * 6 hours (REJUDGE_MS), so the window may not go below QUIET_HOURS_MIN.
 */

/** Hub-wide quiet window in hours; `alert_quiet_hours:<project>` overrides it for one project. */
export const QUIET_HOURS_KEY = 'alert_quiet_hours';
/** Default quiet window: 72 hours (3 days) without a recurrence closes an alert row. */
export const QUIET_HOURS_DEFAULT = 72;
/** Twice the signal sweep's re-judge interval (6 h), so a persisting problem always recurs inside the window. */
export const QUIET_HOURS_MIN = 12;
export const QUIET_HOURS_MAX = 30 * 24;
/** A row whose request is still open closes only after quiet window × this factor (setting, hub-wide). */
export const OPEN_FACTOR_KEY = 'alert_quiet_open_factor';
export const OPEN_FACTOR_DEFAULT = 4;
export const OPEN_FACTOR_MIN = 1;
export const OPEN_FACTOR_MAX = 10;
/** The active-row predicate shared by every "active" reader (metric, alert_list, this pass); `alias` is the table alias. */
export const activeAlertSql = (alias = ''): string => `${alias ? `${alias}.` : ''}closed_at = ''`;
export const MAINTENANCE_SLOT_MS = 30 * 60_000;
const SLOT_KEY = 'alert_maintenance_slot';
/** Rows given a merge key per pass; the rest follow on the next passes. */
const BACKFILL_BATCH = 200;
/** Active rows read for the fold per pass (20 new incidents per project per day keep this far below). */
const FOLD_SCAN = 2000;
const HOUR_MS = 3600_000;

export interface QuietWindows { hours: number; projects: Record<string, number>; openFactor: number }
export interface AlertMaintenance { ran: boolean; keyed: number; merged: number; closed: number }

/** A number from a setting: '' → null (not set), a number → clamped to [min, max], anything else → null with a warning. */
function numberOf(key: string, raw: string, min: number, max: number): number | null {
  if (!raw.trim()) return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    console.warn(JSON.stringify({ event: 'alert_quiet_setting_invalid', key, value: raw.slice(0, 40) }));
    return null;
  }
  return Math.min(max, Math.max(min, value));
}
const hoursOf = (key: string, raw: string): number | null => numberOf(key, raw, QUIET_HOURS_MIN, QUIET_HOURS_MAX);

/** The quiet window of every project (hub-wide setting, default 72 h, and per-project overrides) and the open factor. */
export async function quietWindows(env: Env): Promise<QuietWindows> {
  const hours = hoursOf(QUIET_HOURS_KEY, await getSetting(env, QUIET_HOURS_KEY)) ?? QUIET_HOURS_DEFAULT;
  const openFactor = numberOf(OPEN_FACTOR_KEY, await getSetting(env, OPEN_FACTOR_KEY), OPEN_FACTOR_MIN, OPEN_FACTOR_MAX) ?? OPEN_FACTOR_DEFAULT;
  const prefix = `${QUIET_HOURS_KEY}:`;
  const { results } = await env.DB.prepare('SELECT key, value FROM settings WHERE substr(key, 1, ?) = ?')
    .bind(prefix.length, prefix).all<{ key: string; value: string }>();
  const projects = Object.create(null) as Record<string, number>;
  for (const row of results) {
    const value = hoursOf(row.key, row.value);
    if (value !== null) projects[row.key.slice(prefix.length)] = value;
  }
  return { hours, projects, openFactor };
}

async function backfillKeys(env: Env): Promise<number> {
  const { results } = await env.DB.prepare("SELECT project_id, fingerprint FROM alert_incidents WHERE merge_key = '' LIMIT ?")
    .bind(BACKFILL_BATCH).all<{ project_id: string; fingerprint: string }>();
  if (!results.length) return 0;
  await env.DB.batch(results.map((r) =>
    env.DB.prepare("UPDATE alert_incidents SET merge_key = ? WHERE project_id = ? AND fingerprint = ? AND merge_key = ''")
      .bind(mergeKeyOfFingerprint(r.fingerprint), r.project_id, r.fingerprint)));
  return results.length;
}

interface ActiveRow { project_id: string; fingerprint: string; merge_key: string; request_id: number; open: number }

const terminalList = (): string => TERMINAL_STATUSES.map(() => '?').join(', ');
/** True when the row's incident request exists and is not closed. */
const openRequestSql = (): string =>
  `EXISTS (SELECT 1 FROM requests r WHERE r.id = alert_incidents.request_id AND r.status NOT IN (${terminalList()}))`;

/** Two rows may fold unless each tracks its own open incident request: then both stay, one per request. */
const mayFold = (row: ActiveRow, canon: ActiveRow): boolean => !(row.open && canon.open && row.request_id !== canon.request_id);

/**
 * Folds active rows of one cause (same merge key) onto one of them: the newest one with an open incident request, else
 * the newest; the others keep their history and point at it. A row that tracks another open request stays on its own,
 * and a row is never folded only because it shares a request: the merge key must match too.
 */
async function foldDuplicates(env: Env, at: string): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT project_id, fingerprint, merge_key, request_id, CASE WHEN ${openRequestSql()} THEN 1 ELSE 0 END AS open
       FROM alert_incidents WHERE ${activeAlertSql()} AND merge_key <> ''
      ORDER BY project_id, last_at DESC, fingerprint LIMIT ?`,
  ).bind(...TERMINAL_STATUSES, FOLD_SCAN).all<ActiveRow>();
  const groups = new Map<string, ActiveRow[]>();
  for (const row of results) {
    const group = `${row.project_id}\u0000${row.merge_key}`;
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }
  const folds: Array<{ project: string; fp: string; canon: string }> = [];
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const canons: ActiveRow[] = [];
    // Newest first within open, then the rest (sort is stable over the newest-first read).
    for (const row of [...rows].sort((x, y) => y.open - x.open)) {
      const canon = canons.find((c) => mayFold(row, c));
      if (canon) folds.push({ project: row.project_id, fp: row.fingerprint, canon: canon.fingerprint });
      else canons.push(row);
    }
  }
  if (!folds.length) return 0;
  await env.DB.batch(folds.flatMap((f) => [
    env.DB.prepare(`UPDATE alert_incidents SET merged_into = ?, closed_at = ?, closed_reason = 'merged' WHERE project_id = ? AND fingerprint = ? AND ${activeAlertSql()}`)
      .bind(f.canon, at, f.project, f.fp),
    env.DB.prepare('UPDATE alert_incidents SET merged_into = ? WHERE project_id = ? AND merged_into = ?').bind(f.canon, f.project, f.fp),
  ]));
  return folds.length;
}

/**
 * Closes the active rows of each project whose last alert is older than that project's quiet window, except a row whose
 * incident request is still open: that one waits for the open window (quiet window × open factor).
 */
async function closeQuiet(env: Env, now: number, at: string): Promise<number> {
  const windows = await quietWindows(env);
  const { results } = await env.DB.prepare(`SELECT DISTINCT project_id FROM alert_incidents WHERE ${activeAlertSql()}`).all<{ project_id: string }>();
  if (!results.length) return 0;
  const done = await env.DB.batch(results.map(({ project_id: project }) => {
    const hours = windows.projects[project] ?? windows.hours;
    const quiet = new Date(now - hours * HOUR_MS).toISOString();
    const open = new Date(now - hours * windows.openFactor * HOUR_MS).toISOString();
    return env.DB.prepare(
      `UPDATE alert_incidents SET closed_at = ?, closed_reason = CASE WHEN request_id > 0 AND EXISTS (
         SELECT 1 FROM requests r WHERE r.id = alert_incidents.request_id AND r.status IN (${terminalList()})) THEN 'resolved' ELSE 'quiet' END
       WHERE project_id = ? AND ${activeAlertSql()} AND (last_at < ? OR (last_at < ? AND NOT ${openRequestSql()}))`,
    ).bind(at, ...TERMINAL_STATUSES, project, open, quiet, ...TERMINAL_STATUSES);
  }));
  return done.reduce((sum, r) => sum + Number(r.meta.changes ?? 0), 0);
}

/** Cron entry: once per 30-minute slot. Errors propagate, so the job loop records them (ops.ts recordJobFailures). */
export async function runAlertMaintenance(env: Env, now: number): Promise<AlertMaintenance> {
  const at = new Date(now).toISOString();
  if (!(await setSetting(env, SLOT_KEY, String(Math.floor(now / MAINTENANCE_SLOT_MS)), at))) return { ran: false, keyed: 0, merged: 0, closed: 0 };
  const keyed = await backfillKeys(env);
  const merged = await foldDuplicates(env, at);
  const closed = await closeQuiet(env, now, at);
  console.info(JSON.stringify({ event: 'alert_maintenance', keyed, merged, closed }));
  return { ran: true, keyed, merged, closed };
}
