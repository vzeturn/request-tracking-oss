import type { Env } from '../env';
import { loadTuning } from './dispatchTuning';
import { getSetting, setSetting } from './settings';

/**
 * Wake decision log (RT-1044, ADR 0125): for every standby round and every event wake, the queue it saw, the outcome, and
 * per account its score or the reason it was left out (paused, cooldown, silent, limit_hold, reserve_mode, reserve,
 * lane_mismatch, below_threshold, cap_full, fires_spent, no_slots, ...). Read over MCP with `wake_decisions`.
 *
 * Stored as one setting row (`wake_decisions`, a JSON array, newest first) trimmed to dispatch_tuning.decision_log_keep,
 * so no migration is needed. Writers are serialised by the dispatch coordinator; a rare unserialised fallback fire may
 * lose one entry, which is acceptable for a diagnostic log. Recording never fails a wake: an error is logged and dropped.
 */

export const DECISIONS_KEY = 'wake_decisions';
const REASON_MAX = 120;

export interface AccountDecision {
  account: string;
  /** The account's score (dispatchScoring); null when it was out before scoring. */
  score: number | null;
  /** Why the account got no wake in this decision; absent when it was woken or was ready and not needed. */
  excluded?: string;
  /** Requests waiting in the account's lane, when it was looked at. */
  queue?: number;
  /** Sessions this decision woke on the account. */
  woke?: number;
  /** RT-1532: the pre-wake work check found no work: would_skip:<reason> (shadow) or skipped:<reason> (on). */
  precheck?: string;
  /** RT-1547: for cap_full, what was counted against which cap (capFullReason.capHoldText). */
  cap?: string;
  /** The score's parts, kept for the accounts that were ready (a short list of numbers). */
  parts?: Record<string, string | number | boolean | null>;
}

export interface WakeDecision {
  at: string;
  source: 'round' | 'event';
  /** Event wakes: the project and request the event was for. */
  project?: string;
  request?: number;
  /** Requests waiting for a session over all lanes. */
  queue: number;
  urgent: number;
  unblocker: number;
  outcome: string;
  reason: string;
  accounts: AccountDecision[];
}

/** Stay well under D1's 2 MB row limit whatever `decision_log_keep` is. */
const MAX_BYTES = 900_000;
/** The score parts worth keeping in the log; the rest is recomputable from the readings. */
const KEPT_PARTS = ['reading', 'burn', 'base', 'boost', 'projected_five', 'projected_week', 'reset_soon', 'over_reserve'];

const clip = (text: string): string => (text.length > REASON_MAX ? text.slice(0, REASON_MAX) : text);

function keptParts(parts: Record<string, string | number | boolean | null>): Record<string, string | number | boolean | null> {
  const kept: Record<string, string | number | boolean | null> = {};
  for (const key of KEPT_PARTS) if (key in parts) kept[key] = parts[key] ?? null;
  return kept;
}

function compact(account: AccountDecision): AccountDecision {
  const { parts, excluded, ...rest } = account;
  return {
    ...rest,
    ...(excluded ? { excluded: clip(excluded) } : {}),
    ...(parts ? { parts: keptParts(parts) } : {}),
  };
}

/** The stored log, newest first; an unreadable row is reported and counts as empty. */
async function stored(env: Env): Promise<WakeDecision[]> {
  const raw = await getSetting(env, DECISIONS_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as WakeDecision[] : [];
  } catch (error) {
    console.error(JSON.stringify({ event: 'wake_decisions_unreadable', error: String(error).slice(0, 200) }));
    return [];
  }
}

/** Adds one decision at the front and keeps the newest `decision_log_keep`. Never throws. */
export async function recordDecision(env: Env, decision: WakeDecision): Promise<void> {
  try {
    const { decision_log_keep: keep } = await loadTuning(env);
    const entry: WakeDecision = { ...decision, reason: clip(decision.reason), accounts: decision.accounts.map(compact) };
    const next = [entry, ...(await stored(env))].slice(0, keep);
    let json = JSON.stringify(next);
    while (json.length > MAX_BYTES && next.length > 1) { next.pop(); json = JSON.stringify(next); }
    await setSetting(env, DECISIONS_KEY, json, decision.at);
  } catch (error) {
    console.error(JSON.stringify({ event: 'wake_decision_log_failed', error: String(error).slice(0, 200) }));
  }
}

export interface DecisionSummary {
  total: number;
  woke: number;
  held: number;
  /** Decisions that woke nothing, by reason. */
  by_reason: Record<string, number>;
  /** Accounts left out, by reason, over all decisions. */
  by_exclusion: Record<string, number>;
  latest_at: string | null;
}

export function summarize(decisions: WakeDecision[]): DecisionSummary {
  const summary: DecisionSummary = { total: decisions.length, woke: 0, held: 0, by_reason: {}, by_exclusion: {}, latest_at: decisions[0]?.at ?? null };
  for (const d of decisions) {
    if (d.outcome === 'fired' || d.outcome === 'woke_one') summary.woke += 1;
    else { summary.held += 1; summary.by_reason[d.reason] = (summary.by_reason[d.reason] ?? 0) + 1; }
    for (const a of d.accounts) if (a.excluded) summary.by_exclusion[a.excluded] = (summary.by_exclusion[a.excluded] ?? 0) + 1;
  }
  return summary;
}

/** The newest `limit` decisions (1-200, default 20) and their summary, as the MCP tool answers. */
export async function wakeDecisions(env: Env, input: { limit?: unknown } = {}): Promise<{ decisions: WakeDecision[]; summary: DecisionSummary }> {
  const asked = Number(input.limit ?? 20);
  const limit = Number.isFinite(asked) ? Math.min(200, Math.max(1, Math.floor(asked))) : 20;
  const all = await stored(env);
  return { decisions: all.slice(0, limit), summary: summarize(all) };
}

/** The short form for routine_metrics: counts only, no decisions. */
export async function decisionSummary(env: Env): Promise<DecisionSummary> {
  return summarize(await stored(env));
}
