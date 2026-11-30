import { invalid, type Env } from '../env';
import type { AccountName } from './accountLanes';
import { handOffToImac, isProductionStep, productionStepName } from './productionDenial';
import { cleanText, isRequestCode, isSafeName, recordSessionFailure } from './sessionFailures';

/**
 * RT-1304 (ADR 0149): what happened inside a routine session reaches the hub. lead.sh reads the session's transcript and
 * posts a digest (door mode `session_log`), the iMac pushes digests of its routine run logs (MCP ingest_session_log), and
 * the hub itself notes an account whose wake went unanswered. Each digest is one `session_logs` row whose signals carry a
 * NAME (classifier reason, tool name, HTTP status, door) and a short cleaned detail, never a token, key value or request
 * text. An auto-mode block also writes a session_failures row so the RT-1165 safe mode keeps working.
 */

export const LOG_SOURCES = ['lead', 'collector', 'hub'] as const;
export type LogSource = (typeof LOG_SOURCES)[number];
export const LOG_OUTCOMES = ['ok', 'denied', 'error', 'silent'] as const;
export type LogOutcome = (typeof LOG_OUTCOMES)[number];
export const SIGNAL_KINDS = ['auto_mode_block', 'tool_error', 'api_error', 'hub_error', 'no_callback'] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];

export const MAX_SIGNALS = 20;
export const MAX_SUMMARY = 2000;
const DETAIL_MAX = 200;

export interface Signal { kind: SignalKind; subject: string; detail: string }
export interface SessionLogInput {
  source?: unknown; session_ref?: unknown; request_code?: unknown; outcome?: unknown; signals?: unknown; summary?: unknown;
}
export interface SessionLog {
  source: LogSource; session_ref: string; request_code: string; outcome: LogOutcome;
  denials: number; errors: number; signals: Signal[]; summary: string;
}

/** Shell-style assignments (`VAR=value`, `VAR='value'`) lose their value: a denied command may carry one. */
export function maskAssignments(value: string): string {
  return value.replace(/\b([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|"[^"]*"|[^\s'"]+)/g, '$1=***');
}

const clean = (value: unknown, max: number): string => cleanText(maskAssignments(String(value ?? '')), max);

function parseSignal(raw: unknown, index: number): Signal {
  const s = (raw && typeof raw === 'object' ? raw : {}) as { kind?: unknown; subject?: unknown; detail?: unknown };
  const kind = SIGNAL_KINDS.find((k) => k === s.kind);
  if (!kind) throw invalid(`signals[${index}].kind: one of ${SIGNAL_KINDS.join(', ')}.`);
  const subject = String(s.subject ?? '').trim();
  if (!subject || !isSafeName(subject)) {
    throw invalid(`signals[${index}].subject: a NAME (classifier reason, tool name, HTTP status, door; letters, digits, _ . : / - and spaces), never a value.`);
  }
  return { kind, subject, detail: clean(s.detail, DETAIL_MAX) };
}

/** Validates a digest: known source/outcome, names only, at most MAX_SIGNALS signals, summary cut to MAX_SUMMARY. */
export function parseSessionLog(input: SessionLogInput): SessionLog {
  const source = LOG_SOURCES.find((s) => s === (input.source ?? 'lead'));
  if (!source) throw invalid(`source: one of ${LOG_SOURCES.join(', ')}.`);
  const outcome = LOG_OUTCOMES.find((o) => o === input.outcome);
  if (!outcome) throw invalid(`outcome: one of ${LOG_OUTCOMES.join(', ')}.`);
  const session_ref = String(input.session_ref ?? '').trim();
  if (!isSafeName(session_ref)) throw invalid('session_ref: a short reference (letters, digits, _ . : / -), never a token.');
  const request_code = String(input.request_code ?? '').trim();
  if (!isRequestCode(request_code)) throw invalid('request_code: like RT-1304.');
  if (input.signals !== undefined && !Array.isArray(input.signals)) throw invalid('signals: an array of {kind, subject, detail}.');
  const rawSignals = (input.signals as unknown[] | undefined) ?? [];
  if (rawSignals.length > MAX_SIGNALS) throw invalid(`signals: at most ${MAX_SIGNALS}.`);
  const signals = rawSignals.map(parseSignal);
  const denials = signals.filter((s) => s.kind === 'auto_mode_block').length;
  const errors = signals.filter((s) => s.kind === 'tool_error' || s.kind === 'api_error' || s.kind === 'hub_error').length;
  return { source, session_ref, request_code, outcome, denials, errors, signals, summary: clean(input.summary, MAX_SUMMARY) };
}

/** Stores one digest; every auto-mode block also goes to session_failures (safe mode). Returns the row id. */
export async function recordSessionLog(env: Env, account: AccountName, input: SessionLogInput, now = Date.now()): Promise<{ stored: true; id: number; safe_mode: boolean }> {
  const log = parseSessionLog(input);
  const at = new Date(now).toISOString();
  const row = await env.DB.prepare(
    'INSERT INTO session_logs (account, source, session_ref, request_code, outcome, denials, errors, signals, summary, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
  ).bind(account, log.source, log.session_ref, log.request_code, log.outcome, log.denials, log.errors, JSON.stringify(log.signals), log.summary, at)
    .first<{ id: number }>();
  let safe_mode = false;
  for (const signal of log.signals.filter((s) => s.kind === 'auto_mode_block')) {
    const production = isProductionStep(signal.detail);
    const step = production ? productionStepName(signal.detail) : '';
    const failure = await recordSessionFailure(env, account, {
      kind: production ? 'permission_denied' : 'auto_mode_block', subject: production ? step : signal.subject,
      request_code: log.request_code, detail: signal.detail,
    }, now);
    safe_mode = safe_mode || failure.safe_mode;
    if (production) await handOffToImac(env, log.request_code, step, now);
  }
  console.warn(JSON.stringify({
    event: 'session_log', account, source: log.source, outcome: log.outcome, denials: log.denials, errors: log.errors,
    kinds: [...new Set(log.signals.map((s) => s.kind))],
  }));
  return { stored: true, id: Number(row?.id ?? 0), safe_mode };
}

export interface SessionLogSummary {
  days: number;
  by_account: Record<string, Record<string, number>>;
  by_kind: Record<string, number>;
  top_subjects: Array<{ kind: string; subject: string; count: number }>;
}

/** Digests over the last `days` days (default 7): outcomes per account, signals per kind, and the most named subjects. */
export async function sessionLogSummary(env: Env, days = 7, now = Date.now()): Promise<SessionLogSummary> {
  const span = Math.min(60, Math.max(1, Math.floor(days) || 7));
  const since = new Date(now - span * 86_400_000).toISOString();
  const [{ results: outcomes }, { results: kinds }, { results: subjects }] = await Promise.all([
    env.DB.prepare('SELECT account, outcome, COUNT(*) AS n FROM session_logs WHERE at >= ? GROUP BY account, outcome')
      .bind(since).all<{ account: string; outcome: string; n: number }>(),
    env.DB.prepare(
      "SELECT json_extract(s.value, '$.kind') AS kind, COUNT(*) AS n FROM session_logs l, json_each(l.signals) s WHERE l.at >= ? GROUP BY kind",
    ).bind(since).all<{ kind: string; n: number }>(),
    env.DB.prepare(
      "SELECT json_extract(s.value, '$.kind') AS kind, json_extract(s.value, '$.subject') AS subject, COUNT(*) AS n " +
      'FROM session_logs l, json_each(l.signals) s WHERE l.at >= ? GROUP BY kind, subject ORDER BY n DESC LIMIT 10',
    ).bind(since).all<{ kind: string; subject: string; n: number }>(),
  ]);
  const by_account: SessionLogSummary['by_account'] = {};
  for (const r of outcomes) (by_account[r.account] ??= {})[r.outcome] = r.n;
  const by_kind: Record<string, number> = {};
  for (const k of kinds) by_kind[k.kind] = k.n;
  return { days: span, by_account, by_kind, top_subjects: subjects.map((s) => ({ kind: s.kind, subject: s.subject, count: s.n })) };
}
