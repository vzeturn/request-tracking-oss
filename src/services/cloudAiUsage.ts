import { invalid, nowIso, type Env } from '../env';
import { parseRequestCode, requestCode } from '../shared';
import type { AccountName } from './accountLanes';
import { ingestSessionUsage, MAX_RECORDS, type SessionUsageIn } from './sessionUsage';

/**
 * A cloud lead session's own AI (RT-0605, ADR 0095). The session pushes the token usage of its Claude Code transcripts
 * with its dispatch token as bearer, so no ingest token ever reaches a cloud session. The machine name comes from the
 * account of that token (the body cannot choose it), and the rows go through the same ingestSessionUsage path as the
 * iMac's push: same pricing, validation, size limit and idempotent upsert. The request codes the session names are
 * kept only when they were handed to that account in a dispatch batch; each accepted one ties every pushed session to
 * that request (ai_session_requests), which the 8-hour rollup uses to split a session's measured AI over its requests.
 */

export const MAX_REQUEST_CODES = 50;
export const CLOUD_MACHINE: Record<AccountName, string> = { 'account-1': 'cloud-a1', 'account-2': 'cloud-a2', 'account-3': 'cloud-a3', 'account-4': 'cloud-a4' };

export interface CloudAiUsageResult {
  upserted: number;
  list_cost_usd: number;
  machine: string;
  /** Request codes accepted and tied to the pushed sessions. */
  requests: string[];
  /** Codes not handed to this account in a dispatch batch (or not a request code at all): stored nowhere. */
  ignored_requests: string[];
}

function requestCodes(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((code) => typeof code !== 'string')) throw invalid('requests phải là danh sách mã yêu cầu.');
  if (value.length > MAX_REQUEST_CODES) throw invalid(`Tối đa ${MAX_REQUEST_CODES} mã yêu cầu mỗi lần đẩy.`);
  return [...new Set((value as string[]).map((code) => code.trim()).filter(Boolean))];
}

/** The requests among `ids` that a dispatch batch handed to `account`, with their project. */
async function handedTo(env: Env, account: AccountName, ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT bi.request_id AS id, r.project_id
       FROM batch_items bi JOIN dispatch_batches b ON b.id = bi.batch_id JOIN requests r ON r.id = bi.request_id
      WHERE b.account = ? AND bi.request_id IN (${ids.map(() => '?').join(',')})`,
  ).bind(account, ...ids).all<{ id: number; project_id: string }>();
  return new Map(results.map((row) => [Number(row.id), row.project_id]));
}

export async function ingestCloudAiUsage(env: Env, account: AccountName, raw: unknown): Promise<CloudAiUsageResult> {
  const body = (raw ?? {}) as { records?: unknown; requests?: unknown };
  if (!Array.isArray(body.records)) throw invalid('records là bắt buộc.');
  if (body.records.length > MAX_RECORDS) throw invalid(`Tối đa ${MAX_RECORDS} dòng mỗi lần đẩy.`);
  const codes = requestCodes(body.requests);
  const parsed = codes.map((code) => ({ code, id: parseRequestCode(code) }));
  const handed = await handedTo(env, account, [...new Set(parsed.flatMap((p) => (p.id === null ? [] : [p.id])))]);
  const accepted = [...new Set(parsed.flatMap((p) => (p.id !== null && handed.has(p.id) ? [p.id] : [])))];
  const ignored = parsed.filter((p) => p.id === null || !handed.has(p.id)).map((p) => p.code);
  // A record without a project belongs to the project of the requests, when they all share one.
  const projects = new Set(accepted.map((id) => handed.get(id)));
  const project = projects.size === 1 ? [...projects][0] : undefined;
  const records = (body.records as SessionUsageIn[]).map((r) =>
    (r && typeof r === 'object' && !r.project_id && project ? { ...r, project_id: project } : r));
  const machine = CLOUD_MACHINE[account];
  const stored = await ingestSessionUsage(env, { machine, records }, true);

  const sessions = [...new Set(records.map((r) => String(r.session_id).trim()))];
  if (accepted.length > 0 && sessions.length > 0) {
    await env.DB.prepare(
      `INSERT INTO ai_session_requests (session_id, request_id, account, created_at)
       SELECT s.value, r.value, ?3, ?4 FROM json_each(?1) s, json_each(?2) r WHERE true
       ON CONFLICT (session_id, request_id) DO NOTHING`,
    ).bind(JSON.stringify(sessions), JSON.stringify(accepted), account, nowIso()).run();
  }
  console.info(JSON.stringify({ event: 'cloud_ai_usage', account, rows: stored.upserted, requests: accepted.length, ignored: ignored.length }));
  return { ...stored, machine, requests: accepted.map(requestCode), ignored_requests: ignored };
}
