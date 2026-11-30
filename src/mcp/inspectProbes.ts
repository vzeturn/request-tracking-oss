import { AppError, type Env } from '../env';
import { liveProbe, LATENCY_LIMIT_MS, PROBE_TIMEOUT_MS } from '../services/liveProbe';
import { configuredVapidKeys } from '../services/webPush';
import type { McpResult } from './inspectEvidence';

/**
 * Probe tools of the read-only inspection console (RT-0389, for RT-0366): whether device notifications are set up and
 * working on the running build (`push_status`) and how fast a change reaches a second open screen (`live_latency`).
 * Neither changes request data, creates a notification or writes a timeline event; every call is written to
 * inspect_reads. Nothing that identifies a person or a browser (endpoint, keys, e-mail) is ever returned.
 */

type Row = Record<string, unknown>;

export const PROBE_TOOLS = [
  {
    name: 'push_status',
    description: 'State of device notifications (Web Push) on the running hub, with no endpoint, key or e-mail: whether the server keys are configured (and valid), how many browsers are subscribed in total, how many were reached OK at least once, how many never were, the newest and oldest last-OK time, how many were reached in the last 24 hours, and the same counts for the hub\'s own test accounts (what a page_screenshot session of page "app" signs in as). Whether the "Ứng dụng & thông báo" page shows its push controls is in the page_screenshot readout of page "app". Read only, logged.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'live_latency',
    description: `Measures live updates of request \`id\`: opens two independent streams on the hub's live channel (one as the owner/staff, one as the request's organisation, the same way pages subscribe), publishes one probe event that only those two streams hear (no request changes, no notification, no timeline event, no page reacts), and returns per stream the delivery latency in ms and pass/fail against ${LATENCY_LIMIT_MS} ms, or received=false after ${PROBE_TIMEOUT_MS / 1000} s. Read only, logged.`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', description: 'Request code or number, e.g. "RT-0366".' } } },
  },
] as const;

const json = (value: unknown, isError = false): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

async function logRead(env: Env, requestId: number, tool: string, found: boolean): Promise<void> {
  await env.DB.prepare('INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(requestId, tool, null, 'inspect', new Date().toISOString()).run();
  console.log(JSON.stringify({ event: 'inspect_read', request: requestId, tool, found }));
}

/** Server keys: configured, missing, or present but unusable (webPush logs the reason). */
async function keysState(env: Env): Promise<'configured' | 'missing' | 'invalid'> {
  try {
    return (await configuredVapidKeys(env)) ? 'configured' : 'missing';
  } catch (error) {
    if (error instanceof AppError && error.code === 'PUSH_CONFIG') return 'invalid';
    throw error;
  }
}

const COUNTS = `COUNT(*) AS subscriptions,
  COALESCE(SUM(CASE WHEN s.last_ok_at <> '' THEN 1 ELSE 0 END), 0) AS reached_ok,
  COALESCE(SUM(CASE WHEN s.last_ok_at = '' THEN 1 ELSE 0 END), 0) AS never_ok,
  COALESCE(SUM(CASE WHEN s.last_ok_at >= ? THEN 1 ELSE 0 END), 0) AS reached_last_24h,
  MAX(CASE WHEN s.last_ok_at <> '' THEN s.last_ok_at END) AS newest_ok_at,
  MIN(CASE WHEN s.last_ok_at <> '' THEN s.last_ok_at END) AS oldest_ok_at`;

async function pushStatus(env: Env): Promise<McpResult> {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const all = await env.DB.prepare(`SELECT ${COUNTS} FROM push_subscriptions s`).bind(since).first<Row>();
  const test = await env.DB.prepare(
    `SELECT ${COUNTS} FROM push_subscriptions s JOIN users u ON u.email = s.user_email WHERE u.test_account = 1`,
  ).bind(since).first<Row>();
  await logRead(env, 0, 'push_status', true);
  return json({ server_keys: await keysState(env), all_accounts: all ?? {}, test_accounts: test ?? {}, checked_at: new Date().toISOString() });
}

async function latency(env: Env, id: number | null): Promise<McpResult> {
  if (id === null) return json({ code: 'INVALID', message: 'id is required, e.g. "RT-0366".' }, true);
  let outcome;
  try {
    outcome = await liveProbe(env, id);
  } catch (error) {
    await logRead(env, id, 'live_latency', false);
    console.error(JSON.stringify({ event: 'live_probe_failed', request: id, error: error instanceof Error ? error.message : String(error) }));
    return json({ code: 'PROBE_FAILED', message: 'The live channel could not be probed; try again shortly.' }, true);
  }
  await logRead(env, id, 'live_latency', 'legs' in outcome);
  if ('unavailable' in outcome) return json({ code: 'UNAVAILABLE', message: 'Live updates are not configured on this hub.' }, true);
  if ('missing' in outcome) return json({ code: 'NOT_FOUND', message: `No request ${id}.` }, true);
  return json(outcome);
}

/** Runs one probe tool; undefined when `name` is not one of them. `id` is null when no request was named. */
export async function callProbeTool(env: Env, name: string, id: number | null, _args: Record<string, unknown>): Promise<McpResult | undefined> {
  if (name === 'push_status') return pushStatus(env);
  if (name === 'live_latency') return latency(env, id);
  return undefined;
}
