import type { BatchClient, BatchItem, BatchOutcome } from '../ai/batch';
import { batchUsageOf, type UsageRecord } from '../ai/usage';
import type { Env } from '../env';
import { recordUsage, type UsageKind } from './aiusage';
import { getSetting } from './settings';

/**
 * Batch path of the hub's background AI jobs (RT-1689, ADR 0177). A job whose answer can wait (the lesson book first)
 * submits its calls as one Message Batch instead of calling one by one; the cron polls the open batches and hands each
 * result back to the job's handler. Every answer is recorded in ai_usage at the batch price (half the token price).
 *
 * Off unless the setting `ai_batch_jobs` says otherwise: '' / 'off' = off (default), '1' / 'on' / 'all' = every kind
 * below, or a comma list of kinds ('lesson'). It is a row in `settings`, so it flips without a deploy.
 */
export const BATCH_SETTING = 'ai_batch_jobs';
export const BATCH_KINDS = ['lesson'] as const satisfies readonly UsageKind[];
export type BatchKind = (typeof BATCH_KINDS)[number];
/** Open batches polled per cron run; a batch ends within 24 hours, so the queue never grows past a handful. */
const POLL_PER_RUN = 10;

export function batchKindsOf(value: string): Set<BatchKind> {
  const v = value.trim().toLowerCase();
  if (v === '1' || v === 'on' || v === 'true' || v === 'all') return new Set(BATCH_KINDS);
  const named = v.split(',').map((s) => s.trim());
  return new Set(BATCH_KINDS.filter((k) => named.includes(k)));
}

export async function batchEnabled(env: Env, kind: BatchKind): Promise<boolean> {
  return batchKindsOf(await getSetting(env, BATCH_SETTING)).has(kind);
}

/** One call of a job: the request, the model it runs on and what the handler needs to finish it (stored as JSON). */
export interface JobItem<C> { customId: string; model: string; params: BatchItem['params']; context: C }

/** Submits the items as one batch and stores it; throws when the API refuses (the job then calls synchronously). */
export async function submitBatch<C>(env: Env, client: BatchClient, kind: BatchKind, items: JobItem<C>[], at: string): Promise<string> {
  const ref = await client.create(items.map((i): BatchItem => ({ customId: i.customId, params: i.params })));
  const payload = Object.fromEntries(items.map((i) => [i.customId, { model: i.model, context: i.context }]));
  await env.DB.prepare(
    'INSERT INTO ai_batches (kind, batch_id, key_slot, state, items, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(kind, ref.id, client.slot, 'in_progress', items.length, JSON.stringify(payload), at).run();
  console.info(JSON.stringify({ event: 'ai_batch_submitted', kind, batch: ref.id, slot: client.slot, items: items.length }));
  return ref.id;
}

/** What a handler gets for one item: its context, the outcome and the usage already recorded (null when no answer). */
export interface BatchDone<C> { customId: string; model: string; context: C; outcome: BatchOutcome; usage: UsageRecord | null }
export type BatchHandler = (env: Env, done: BatchDone<unknown>, at: string) => Promise<void>;

export interface BatchPollReport { open: number; ended: number; items: number; failed: number }

interface BatchRow { id: number; kind: BatchKind; batch_id: string; key_slot: number; payload: string }

/**
 * Cron entry: polls the open batches. An ended batch is claimed (compare-and-set on its state, so two runs never
 * handle it twice), every answer is recorded at the batch price and handed to the kind's handler. A batch whose key is
 * gone can never be read again: it is closed as failed and its items reach the handler as errored, so the job still
 * finishes them. A handler failure is logged and kept on the row; the other items go on.
 */
export async function pollBatches(
  env: Env, now: number, clientFor: (slot: number) => BatchClient | null, handlers: Partial<Record<BatchKind, BatchHandler>>,
): Promise<BatchPollReport> {
  const report: BatchPollReport = { open: 0, ended: 0, items: 0, failed: 0 };
  const at = new Date(now).toISOString();
  const { results } = await env.DB.prepare(
    "SELECT id, kind, batch_id, key_slot, payload FROM ai_batches WHERE state = 'in_progress' ORDER BY id LIMIT ?",
  ).bind(POLL_PER_RUN).all<BatchRow>();
  for (const row of results) {
    try {
      await pollOne(env, row, clientFor(row.key_slot), handlers, at, report);
    } catch (error) {
      // An unreachable API or a bad answer: the batch stays open and the next run polls it again.
      console.error(JSON.stringify({ event: 'ai_batch_poll_failed', kind: row.kind, batch: row.batch_id, error: String(error) }));
      report.failed += 1;
    }
  }
  return report;
}

async function pollOne(
  env: Env, row: BatchRow, client: BatchClient | null, handlers: Partial<Record<BatchKind, BatchHandler>>, at: string, report: BatchPollReport,
): Promise<void> {
  let outcomes: BatchOutcome[];
  let state: 'ended' | 'failed' = 'ended';
  let error = '';
  if (!client) {
    state = 'failed';
    error = `key ${row.key_slot} is not set: the batch cannot be read`;
    outcomes = Object.keys(JSON.parse(row.payload) as object).map((customId) => ({ customId, type: 'errored', error }));
  } else {
    const ref = await client.retrieve(row.batch_id);
    await env.DB.prepare('UPDATE ai_batches SET polled_at = ? WHERE id = ?').bind(at, row.id).run();
    if (ref.state !== 'ended') { report.open += 1; return; }
    outcomes = await client.results(row.batch_id);
  }
  const claimed = await env.DB.prepare(
    "UPDATE ai_batches SET state = ?, ended_at = ?, error = ? WHERE id = ? AND state = 'in_progress'",
  ).bind(state, at, error, row.id).run();
  if ((claimed.meta.changes ?? 0) === 0) return;
  const { cost, failures } = await handleOutcomes(env, row, outcomes, handlers[row.kind], at);
  await env.DB.prepare('UPDATE ai_batches SET cost_usd = ?, error = ? WHERE id = ?')
    .bind(cost, [error, ...failures].filter(Boolean).join('; ').slice(0, 1000), row.id).run();
  report.ended += 1;
  report.items += outcomes.length;
  report.failed += failures.length + (state === 'failed' ? 1 : 0);
  console.info(JSON.stringify({ event: 'ai_batch_ended', kind: row.kind, batch: row.batch_id, state, items: outcomes.length, cost, failures: failures.length }));
}

async function handleOutcomes(
  env: Env, row: BatchRow, outcomes: BatchOutcome[], handler: BatchHandler | undefined, at: string,
): Promise<{ cost: number; failures: string[] }> {
  const payload = JSON.parse(row.payload) as Record<string, { model: string; context: unknown }>;
  const failures: string[] = [];
  let cost = 0;
  for (const outcome of outcomes) {
    const item = payload[outcome.customId];
    if (!item) { failures.push(`${outcome.customId}: not in this batch`); continue; }
    const response = outcome.type === 'succeeded' ? outcome.response : undefined;
    const usage = response ? batchUsageOf(response.model || item.model, response.usage, row.key_slot) : null;
    if (usage) {
      cost += usage.costUsd;
      await recordUsage(env, row.kind, usage);
    }
    if (!handler) { failures.push(`${outcome.customId}: no handler for ${row.kind}`); continue; }
    try {
      await handler(env, { customId: outcome.customId, model: item.model, context: item.context, outcome, usage }, at);
    } catch (error) {
      console.error(JSON.stringify({ event: 'ai_batch_item_failed', kind: row.kind, batch: row.batch_id, item: outcome.customId, error: String(error) }));
      failures.push(`${outcome.customId}: ${String(error).slice(0, 200)}`);
    }
  }
  return { cost, failures };
}
