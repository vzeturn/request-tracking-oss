import { invalid, nowIso } from '../env';
import { usageOf } from '../ai/usage';

/**
 * AI used by coding sessions (RT-0391, ADR 0066), measured from Claude Code transcripts on a machine or in a cloud
 * session and pushed to POST /api/ingest/ai-usage. A record carries the running total of one session and model in one
 * 8-hour slot of a Vietnam day (slot = 0, 8 or 16, the hour it starts), so a re-push replaces the row instead of adding
 * to it, whichever machine sends it. The hub prices the tokens with its own price list.
 */
export interface SessionUsageIn {
  session_id: string; day: string; slot: number; model: string; project_id?: string | null;
  input_tokens?: number; cache_read?: number; cache_write_5m?: number; cache_write_1h?: number; output_tokens?: number;
  attended_minutes?: number;
}

export const MAX_RECORDS = 1000;
const SLOTS: readonly unknown[] = [0, 8, 16];

/** A real calendar day as YYYY-MM-DD (not 2026-02-30). */
export const isCalendarDay = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

const count = (value: unknown, field: string): number => {
  if (value === undefined || value === null) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1e12) throw invalid(`${field} phải là số không âm.`);
  return Math.round(n);
};
const text = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid(`${field} là bắt buộc (tối đa ${max} ký tự).`);
  return value.trim();
};

/**
 * `keepOthers` (the cloud dispatch-token path, RT-0605): a push never takes over a row another machine owns, so a cloud
 * session cannot relabel an iMac row and drop it from the iMac budget. The ingest-token path keeps the old rule.
 */
export async function ingestSessionUsage(
  env: { DB: D1Database }, raw: unknown, keepOthers = false,
): Promise<{ upserted: number; list_cost_usd: number }> {
  const body = raw as { machine?: unknown; records?: unknown };
  const machine = text(body?.machine, 'machine', 64);
  if (!Array.isArray(body.records)) throw invalid('records là bắt buộc.');
  if (body.records.length > MAX_RECORDS) throw invalid(`Tối đa ${MAX_RECORDS} dòng mỗi lần đẩy.`);
  const known = new Set((await env.DB.prepare('SELECT id FROM projects').all<{ id: string }>()).results.map((p) => p.id));
  const at = nowIso();
  let total = 0;
  const stmts = (body.records as SessionUsageIn[]).map((r, i) => {
    const session = text(r?.session_id, `records[${i}].session_id`, 120);
    const model = text(r?.model, `records[${i}].model`, 80);
    if (!isCalendarDay(r.day)) throw invalid(`records[${i}].day phải là ngày có thật dạng YYYY-MM-DD.`);
    if (!SLOTS.includes(r.slot)) throw invalid(`records[${i}].slot phải là 0, 8 hoặc 16.`);
    const project = typeof r.project_id === 'string' && known.has(r.project_id) ? r.project_id : null;
    const input = count(r.input_tokens, 'input_tokens');
    const read = count(r.cache_read, 'cache_read');
    const write5m = count(r.cache_write_5m, 'cache_write_5m');
    const write1h = count(r.cache_write_1h, 'cache_write_1h');
    const output = count(r.output_tokens, 'output_tokens');
    const attended = Number(r.attended_minutes ?? 0);
    if (!Number.isFinite(attended) || attended < 0 || attended > 1440) throw invalid('attended_minutes phải trong 0–1440.');
    // The API list price with its cache rates: what the same tokens cost through the API (usageOf.costUsd).
    const usd = usageOf(model, {
      input_tokens: input, output_tokens: output, cache_read_input_tokens: read,
      cache_creation_input_tokens: write5m + write1h, cache_creation: { ephemeral_1h_input_tokens: write1h },
    }).costUsd;
    total += usd;
    return env.DB.prepare(
      `INSERT INTO ai_session_usage (session_id, day, slot, model, machine, project_id, input_tokens, cache_read, cache_write_5m,
         cache_write_1h, output_tokens, attended_minutes, list_cost_usd, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (session_id, day, slot, model) DO UPDATE SET machine = excluded.machine, project_id = excluded.project_id,
         input_tokens = excluded.input_tokens, cache_read = excluded.cache_read, cache_write_5m = excluded.cache_write_5m,
         cache_write_1h = excluded.cache_write_1h, output_tokens = excluded.output_tokens,
         attended_minutes = excluded.attended_minutes, list_cost_usd = excluded.list_cost_usd, received_at = excluded.received_at
       ${keepOthers ? 'WHERE ai_session_usage.machine = excluded.machine' : ''}`,
    ).bind(session, r.day, r.slot, model, machine, project, input, read, write5m, write1h, output, Math.round(attended * 100) / 100, usd, at);
  });
  if (stmts.length > 0) await env.DB.batch(stmts);
  return { upserted: stmts.length, list_cost_usd: Math.round(total * 1e6) / 1e6 };
}
