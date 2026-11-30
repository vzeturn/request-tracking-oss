import type { Env } from '../env';
import { requestCode } from '../shared';
import { HUB_ANSWERER } from './decisionAsk';
import { getSetting, setSetting } from './settings';

/**
 * RT-1048: the owner gets ONE summary a day of what the AI hub decided on their behalf (instead of one message per
 * question). Sources: decision cards the hub answered (decision_asks.answered_by = hub) and bare waits it released
 * (events kind owner_wait_auto_answered). Sent at most once per day through the injected `post` (Discord in production),
 * and only when there is something to say; the day is marked sent only after the post succeeded.
 */
export const DIGEST_KEY = 'decision_digest_sent_at';
export const DIGEST_EVERY_MS = 24 * 3_600_000;
const MAX_LINES = 25;

export interface DigestEntry { code: string; text: string }
export type DigestPost = (text: string) => Promise<void>;

/** The message body: pure, so tests read it. */
export function digestText(entries: DigestEntry[]): string {
  if (entries.length === 0) return '';
  const shown = entries.slice(0, MAX_LINES).map((e) => `• ${e.code}: ${e.text}`);
  const more = entries.length > MAX_LINES ? [`… và ${entries.length - MAX_LINES} quyết định khác (xem nhật ký từng yêu cầu).`] : [];
  return [`🤖 AI đã tự quyết ${entries.length} việc trong 24 giờ qua (không cần owner chạm):`, ...shown, ...more].join('\n');
}

export async function collectDecisions(env: Env, sinceIso: string): Promise<DigestEntry[]> {
  const asks = await env.DB.prepare(
    "SELECT request_id, ask, answer FROM decision_asks WHERE answered_by = ? AND created_at >= ? ORDER BY id LIMIT 200",
  ).bind(HUB_ANSWERER, sinceIso).all<{ request_id: number; ask: string; answer: string }>();
  const waits = await env.DB.prepare(
    "SELECT request_id, detail FROM events WHERE kind = 'owner_wait_auto_answered' AND created_at >= ? ORDER BY id LIMIT 200",
  ).bind(sinceIso).all<{ request_id: number; detail: string }>();
  const entries: DigestEntry[] = [];
  for (const row of asks.results ?? []) {
    let question = '';
    try { question = String((JSON.parse(row.ask) as { question?: string }).question ?? ''); } catch { question = ''; }
    entries.push({ code: requestCode(row.request_id), text: `${question.slice(0, 120)} → ${row.answer.slice(0, 80)}` });
  }
  for (const row of waits.results ?? []) {
    const choice = String(row.detail).split('|').slice(1).join('|');
    entries.push({ code: requestCode(row.request_id), text: `câu chờ owner → ${choice.slice(0, 120)}` });
  }
  return entries;
}

/** Cron entry: posts the daily summary when 24 h passed since the last one and there is something to report. Returns the number of decisions sent. */
export async function runDecisionDigest(env: Env, now: number, post: DigestPost): Promise<number> {
  const last = Date.parse(await getSetting(env, DIGEST_KEY));
  if (Number.isFinite(last) && now - last < DIGEST_EVERY_MS) return 0;
  const since = new Date(Number.isFinite(last) ? last : now - DIGEST_EVERY_MS).toISOString();
  const entries = await collectDecisions(env, since);
  if (entries.length === 0) return 0;
  await post(digestText(entries));
  await setSetting(env, DIGEST_KEY, new Date(now).toISOString(), new Date(now).toISOString());
  return entries.length;
}
