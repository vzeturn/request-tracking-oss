import type { Env } from '../env';
import { requestCode } from '../shared';
import { redact } from './evidence';

/**
 * Where a request came from when it was created through the chat (RT-0400, RT-0398; ADR 0063), for the read-only
 * inspection console. Owner condition: a real person's conversation never leaves this module as text, e-mail or name;
 * only the source mark, status, counts, model, cost, timestamps and organisation. Only a test account's own
 * conversation is returned, redacted and clipped.
 */

type Row = Record<string, unknown>;

export const SOURCE_LIMIT_DEFAULT = 10;
export const SOURCE_LIMIT_MAX = 20;
export const MESSAGE_CHARS_MAX = 600;
export const MESSAGES_MAX = 40;
export const WITHHELD = "withheld: a real person's conversation (RT-0398/RT-0400 owner condition)";
const WEEK_MS = 7 * 24 * 3600 * 1000;
const COST_DIGITS = 10_000;

const round = (n: number): number => Math.round(n * COST_DIGITS) / COST_DIGITS;

export function sourceLimit(value: unknown): number {
  const asked = Math.trunc(Number(value));
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked, SOURCE_LIMIT_MAX) : SOURCE_LIMIT_DEFAULT;
}

interface Message { role: string; text: string }

/** The saved transcript as clipped, redacted messages; null when the stored text is not a JSON list of messages. */
function readTranscript(raw: unknown, sessionId: number): { total: number; messages: Message[] } | null {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) throw new Error('not a list');
    const all = parsed.map((item) => {
      const m = (item ?? {}) as Row;
      return { role: String(m.role ?? ''), text: String(m.text ?? '') };
    });
    return {
      total: all.length,
      messages: all.slice(0, MESSAGES_MAX).map((m) => ({ role: m.role, text: redact(m.text).slice(0, MESSAGE_CHARS_MAX) })),
    };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'chat_source_transcript_unreadable', session: sessionId, error: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

const SESSION_SQL = `SELECT s.id, s.org, s.user_email, s.transcript, s.request_id, s.request_created_at, s.created_at, s.updated_at,
       COALESCE(u.test_account, 0) AS test_account
  FROM chat_sessions s LEFT JOIN users u ON u.email = s.user_email`;

async function shape(env: Env, sessions: Row[]): Promise<Array<Record<string, unknown>>> {
  if (!sessions.length) return [];
  const marks = sessions.map(() => '?').join(',');
  const ids = sessions.map((s) => Number(s.id));
  const turns = await env.DB.prepare(
    `SELECT session_id, outcome, model, COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS cost FROM chat_turns
      WHERE session_id IN (${marks}) GROUP BY session_id, outcome, model`,
  ).bind(...ids).all<Row>();
  const codes = new Map<number, string>();
  return sessions.map((s) => {
    const mine = (turns.results ?? []).filter((t) => Number(t.session_id) === Number(s.id));
    const byOutcome: Record<string, number> = {};
    let cost = 0;
    for (const t of mine) { byOutcome[String(t.outcome)] = (byOutcome[String(t.outcome)] ?? 0) + Number(t.n); cost += Number(t.cost); }
    const test = Number(s.test_account) === 1;
    const rid = s.request_id === null || s.request_id === undefined ? null : Number(s.request_id);
    if (rid !== null && !codes.has(rid)) codes.set(rid, requestCode(rid));
    const out: Record<string, unknown> = {
      session_id: Number(s.id), org: s.org, created_at: s.created_at, updated_at: s.updated_at,
      request: rid === null ? null : codes.get(rid), request_created_at: s.request_created_at ?? null,
      test_account: test, account: test ? s.user_email : null,
      turns: { total: mine.reduce((sum, t) => sum + Number(t.n), 0), by_outcome: byOutcome },
      models: [...new Set(mine.map((t) => String(t.model)).filter(Boolean))].sort(),
      cost_usd: round(cost),
    };
    const transcript = readTranscript(s.transcript, Number(s.id));
    if (!transcript) { out.transcript_unreadable = true; return out; }
    if (test) out.transcript = transcript.messages;
    else { out.transcript = WITHHELD; out.messages = transcript.total; }
    return out;
  });
}

export type SourceResult = { found: false } | { found: true; body: Record<string, unknown> };

export async function chatSource(env: Env, args: { id: number | null; sessionId: number | null; limit: number }): Promise<SourceResult> {
  if (args.id !== null) {
    const request = await env.DB.prepare('SELECT id, project_id, status, created_at FROM requests WHERE id = ?').bind(args.id).first<Row>();
    if (!request) return { found: false };
    const event = await env.DB.prepare("SELECT actor_kind, created_at FROM events WHERE request_id = ? AND kind = 'created_via_chat' ORDER BY id LIMIT 1")
      .bind(args.id).first<Row>();
    // A conversation may create several requests (RT-1690): chat_sessions marks the first, chat_session_requests every one.
    const rows = await env.DB.prepare(
      `${SESSION_SQL} WHERE s.request_id = ? OR s.id IN (SELECT session_id FROM chat_session_requests WHERE request_id = ?) ORDER BY s.id LIMIT ${SOURCE_LIMIT_MAX}`,
    ).bind(args.id, args.id).all<Row>();
    const sessions = await shape(env, rows.results ?? []);
    const via = event !== null || sessions.length > 0;
    return { found: true, body: {
      request: { code: requestCode(args.id), project: request.project_id, status: request.status, created_at: request.created_at },
      created_via_chat: via,
      created_via_chat_event: event ? { at: event.created_at, actor_kind: event.actor_kind } : null,
      sessions: via ? sessions : [],
    } };
  }
  if (args.sessionId !== null) {
    const row = await env.DB.prepare(`${SESSION_SQL} WHERE s.id = ?`).bind(args.sessionId).first<Row>();
    if (!row) return { found: false };
    return { found: true, body: { session: (await shape(env, [row]))[0] } };
  }
  const rows = await env.DB.prepare(`${SESSION_SQL} ORDER BY s.updated_at DESC, s.id DESC LIMIT ?`).bind(args.limit).all<Row>();
  const since = new Date(Date.now() - WEEK_MS).toISOString();
  const sessionsWeek = await env.DB.prepare('SELECT COUNT(*) AS n, SUM(CASE WHEN request_id IS NOT NULL THEN 1 ELSE 0 END) AS created FROM chat_sessions WHERE created_at >= ?')
    .bind(since).first<Row>();
  const spend = await env.DB.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd, COUNT(*) AS turns FROM chat_turns WHERE created_at >= ?').bind(since).first<Row>();
  return { found: true, body: {
    last_7_days: { since, sessions: Number(sessionsWeek?.n ?? 0), created_requests: Number(sessionsWeek?.created ?? 0), turns: Number(spend?.turns ?? 0), cost_usd: round(Number(spend?.usd ?? 0)) },
    limit: args.limit, sessions: await shape(env, rows.results ?? []),
  } };
}
