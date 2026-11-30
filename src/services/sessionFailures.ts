import { invalid, type Env } from '../env';
import type { AccountName } from './accountLanes';
import { getSetting, setSetting } from './settings';

/**
 * RT-1165: why a routine session could not work, as data. lead.sh (preflight) and the session itself report a typed
 * failure with the NAME of the key, tool or door involved, never a value; the hub stores it in session_failures,
 * shows it per account in routine_metrics, and puts an account whose failures of one kind pile up into a one-hour
 * pause (the safe mode) so it stops waking sessions that will fail the same way.
 */

export const FAILURE_KINDS = ['key_missing', 'key_expired', 'access_denied', 'auto_mode_block', 'tool_forbidden', 'permission_denied'] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

/** Same-kind failures of one account within WARN_WINDOW_MS that trip the safe mode (setting session_failure_threshold). */
export const DEFAULT_THRESHOLD = 5;
export const WARN_WINDOW_MS = 3_600_000;
export const SAFE_PAUSE_MS = 3_600_000;

const NAME = /^[A-Za-z0-9_.:/ -]{0,80}$/;
/** A subject that is a token, not a name: a known secret prefix, or a 24+ run that is not an ENV_NAME. */
const LOOKS_SECRET = /(^|[^A-Za-z0-9])(ghp_|gho_|ghs_|github_pat_|sk-|cfast_|cp_\d)|(?<![A-Za-z0-9_])(?![A-Z][A-Z0-9_]*(?![A-Za-z0-9_]))[A-Za-z0-9_+=-]{24,}/;
const CODE = /^(RT-\d{4,6})?$/;
const DOORS = ['', 'mcp_cloud', 'mcp_dispatch', 'mcp_inspect', 'mcp_partner', 'cloud_files', 'github', 'fly', 'cloudflare', 'sentry', 'other'];

export interface FailureInput { kind?: unknown; subject?: unknown; door?: unknown; request_code?: unknown; detail?: unknown }

/** Text without anything that looks like a secret: long unbroken tokens are cut out; at most `max` characters. */
export function cleanText(value: unknown, max: number): string {
  return String(value ?? '').replace(/[A-Za-z0-9_+/=.-]{24,}/g, '[cut]').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** A detail line without anything that looks like a secret: long unbroken tokens are cut out. */
export function cleanDetail(value: unknown): string {
  return cleanText(value, 200);
}

/** RT-1304: a NAME (key, tool, door, classifier reason), never a value: the charset rule plus the token look. */
export function isSafeName(value: string): boolean {
  return NAME.test(value) && !LOOKS_SECRET.test(value);
}

/** '' or a request code such as RT-1165. */
export function isRequestCode(value: string): boolean {
  return CODE.test(value);
}

export function parseFailure(input: FailureInput): { kind: FailureKind; subject: string; door: string; request_code: string; detail: string } {
  const kind = FAILURE_KINDS.find((k) => k === input.kind);
  if (!kind) throw invalid(`kind: one of ${FAILURE_KINDS.join(', ')}.`);
  const subject = String(input.subject ?? '').trim();
  if (!isSafeName(subject)) throw invalid('subject: the NAME of the key, tool or door (letters, digits, _ . : / - only), never a value.');
  const door = String(input.door ?? '');
  if (!DOORS.includes(door)) throw invalid(`door: one of ${DOORS.filter(Boolean).join(', ')}.`);
  const request_code = String(input.request_code ?? '');
  if (!isRequestCode(request_code)) throw invalid('request_code: like RT-1165.');
  return { kind, subject, door, request_code, detail: cleanDetail(input.detail) };
}

/** Stores one failure and returns whether this report tripped the safe mode of the account. */
export async function recordSessionFailure(env: Env, account: AccountName, input: FailureInput, now = Date.now()): Promise<{ stored: true; safe_mode: boolean }> {
  const f = parseFailure(input);
  const at = new Date(now).toISOString();
  await env.DB.prepare('INSERT INTO session_failures (account, kind, subject, door, request_code, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(account, f.kind, f.subject, f.door, f.request_code, f.detail, at).run();
  console.warn(JSON.stringify({ event: 'session_failure', account, kind: f.kind, subject: f.subject, door: f.door }));
  return { stored: true, safe_mode: await warnEarly(env, account, f.kind, now) };
}

export async function recordPreflight(env: Env, account: AccountName, ok: boolean, missing: unknown, now = Date.now()): Promise<void> {
  const names = (Array.isArray(missing) ? missing : []).map((m) => String(m).trim()).filter((m) => NAME.test(m) && m).slice(0, 20);
  await env.DB.prepare('INSERT INTO session_preflights (account, ok, missing, at) VALUES (?, ?, ?, ?)')
    .bind(account, ok ? 1 : 0, names.join(','), new Date(now).toISOString()).run();
}

async function thresholdOf(env: Env): Promise<number> {
  const raw = Number(await getSetting(env, 'session_failure_threshold'));
  return Number.isInteger(raw) && raw >= 2 && raw <= 100 ? raw : DEFAULT_THRESHOLD;
}

/**
 * RT-1165 F: `threshold` or more failures of one kind on one account within an hour pause the account for an hour
 * (once: an account already paused, drained or in reserve is left as the owner set it) and say why in the mode log.
 */
export async function warnEarly(env: Env, account: AccountName, kind: FailureKind, now: number): Promise<boolean> {
  const since = new Date(now - WARN_WINDOW_MS).toISOString();
  // Counted per request and 10-minute bucket (one session's preflight writes a row per missing name, and lead.sh runs it
  // each round); a key only this request names (key_missing, door other) is the request's fault, not the account's.
  const row = await env.DB.prepare(
    "SELECT COUNT(DISTINCT request_code || '|' || substr(at, 1, 15)) AS n FROM session_failures WHERE account = ? AND kind = ? AND at >= ? AND NOT (kind = 'key_missing' AND door = 'other')",
  ).bind(account, kind, since).first<{ n: number }>();
  if (Number(row?.n ?? 0) < (await thresholdOf(env))) return false;
  const key = `account_mode_${account}`;
  const current = await getSetting(env, key);
  if (current) {
    try {
      const state = JSON.parse(current) as { mode?: string; until?: string };
      if (state.mode && state.mode !== 'active' && (!state.until || Date.parse(state.until) > now)) return false;
    } catch (error) {
      console.error(JSON.stringify({ event: 'session_failure_mode_unreadable', account, error: String(error).slice(0, 120) }));
      return false;
    }
  }
  const at = new Date(now).toISOString();
  const until = new Date(now + SAFE_PAUSE_MS).toISOString();
  const reason = `Hub: ${row?.n} session failures "${kind}" in the last hour (RT-1165): paused until the cause is fixed.`;
  await setSetting(env, key, JSON.stringify({ mode: 'paused', until, reason, by: 'hub:session-failures', at }), at);
  await env.DB.prepare('INSERT INTO account_mode_log (account, mode, until, reason, set_by, at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(account, 'paused', until, reason, 'hub:session-failures', at).run();
  console.warn(JSON.stringify({ event: 'session_failure_safe_mode', account, kind, until }));
  return true;
}

export interface FailureSummary {
  days: number;
  by_account: Record<string, Record<string, number>>;
  by_day: Record<string, number>;
  top_subjects: Array<{ kind: string; subject: string; count: number }>;
  preflight: { runs: number; passed: number; pass_rate: number | null; missing: Record<string, number> };
}

/** Failures over the last `days` days (default 7): per account and kind, per day, the most named keys/tools, and the preflight pass rate. */
export async function failureSummary(env: Env, days = 7, now = Date.now()): Promise<FailureSummary> {
  const span = Math.min(60, Math.max(1, Math.floor(days) || 7));
  const since = new Date(now - span * 86_400_000).toISOString();
  const { results: rows } = await env.DB.prepare(
    'SELECT account, kind, substr(at, 1, 10) AS day, COUNT(*) AS n FROM session_failures WHERE at >= ? GROUP BY account, kind, day',
  ).bind(since).all<{ account: string; kind: string; day: string; n: number }>();
  const { results: subjects } = await env.DB.prepare(
    "SELECT kind, subject, COUNT(*) AS n FROM session_failures WHERE at >= ? AND subject <> '' GROUP BY kind, subject ORDER BY n DESC LIMIT 10",
  ).bind(since).all<{ kind: string; subject: string; n: number }>();
  const { results: pre } = await env.DB.prepare('SELECT ok, missing FROM session_preflights WHERE at >= ?').bind(since).all<{ ok: number; missing: string }>();
  const by_account: FailureSummary['by_account'] = {};
  const by_day: Record<string, number> = {};
  for (const r of rows) {
    (by_account[r.account] ??= {})[r.kind] = (by_account[r.account]?.[r.kind] ?? 0) + r.n;
    by_day[r.day] = (by_day[r.day] ?? 0) + r.n;
  }
  const missing: Record<string, number> = {};
  for (const p of pre) for (const name of p.missing.split(',').filter(Boolean)) missing[name] = (missing[name] ?? 0) + 1;
  const passed = pre.filter((p) => p.ok === 1).length;
  return {
    days: span, by_account, by_day,
    top_subjects: subjects.map((s) => ({ kind: s.kind, subject: s.subject, count: s.n })),
    preflight: { runs: pre.length, passed, pass_rate: pre.length ? Math.round((passed / pre.length) * 1000) / 1000 : null, missing },
  };
}
