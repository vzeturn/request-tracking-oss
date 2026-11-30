import { AppError, nowIso, type Env } from '../env';
import { eventStmt, type Ctx } from './context';
import { HUB_ANSWERER, recommendedOf, type DecisionAsk, type DecisionStatus, type Tier, type TierDecision } from './decisionAsk';
import { setWaiting } from './workflow';
import { raiseOwnerAlert, settleOwnerAlert } from './ownerAlerts';
import { ESCALATION, urgencyOf } from './ownerEscalation';
import { requestCode } from '../shared';

/**
 * Decision asks on the hub channel (RT-0864, ADR 0115). Every permission ask of a cloud session becomes one row here and
 * one card on the hub's channel, posted through the DecisionCardPort (the Discord adapter, src/discord/decisionPost.ts,
 * plugged in by the composition root). Within the hub's autonomy the card is posted already answered; outside it the request
 * waits on the owner and the card carries the one-tap answers (answered by decisionAnswer.ts).
 */

export type DecisionSource = 'imac_access' | 'capability' | 'set_waiting' | 'hub_call';
/** What applying an answer needs; never a secret (names and reasons only). */
export interface DecisionContext { missing?: string[]; why?: string; project_id?: string; physical?: boolean }
export interface DecisionRow {
  id: number; request_id: number; source: DecisionSource; ask: DecisionAsk; context: DecisionContext; tier: Tier;
  tier_reason: string; status: DecisionStatus; answer: string; answered_by: string; discord_channel_id: string; discord_message_id: string;
}

const shape = (row: Record<string, unknown>): DecisionRow => ({
  id: Number(row.id), request_id: Number(row.request_id), source: row.source as DecisionSource,
  ask: JSON.parse(String(row.ask)) as DecisionAsk, context: row.context ? JSON.parse(String(row.context)) as DecisionContext : {},
  tier: row.tier as Tier, tier_reason: String(row.tier_reason), status: row.status as DecisionStatus, answer: String(row.answer),
  answered_by: String(row.answered_by), discord_channel_id: String(row.discord_channel_id), discord_message_id: String(row.discord_message_id),
});

export async function loadDecision(env: Env, id: number): Promise<DecisionRow> {
  const row = await env.DB.prepare('SELECT * FROM decision_asks WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy câu hỏi quyết định.');
  return shape(row);
}

export async function openDecisionOf(env: Env, requestId: number): Promise<DecisionRow | null> {
  const row = await env.DB.prepare("SELECT * FROM decision_asks WHERE request_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1")
    .bind(requestId).first<Record<string, unknown>>();
  return row ? shape(row) : null;
}

interface RecordInput {
  source: DecisionSource; ask: DecisionAsk; context: DecisionContext; tier: TierDecision;
  status: DecisionStatus; answer?: string; answeredBy?: string;
}

/** Stores an ask; an older open ask of the same request is closed, so a request never shows two open cards. */
async function recordDecision(ctx: Ctx, requestId: number, input: RecordInput): Promise<{ id: number; closed: DecisionRow[] }> {
  const db = ctx.env.DB;
  const at = nowIso();
  const stale = (await db.prepare("SELECT * FROM decision_asks WHERE request_id = ? AND status = 'open'").bind(requestId)
    .all<Record<string, unknown>>()).results.map(shape);
  const results = await db.batch([
    db.prepare("UPDATE decision_asks SET status = 'closed', answer = 'Đã thay bằng câu hỏi mới hơn.', answered_at = ? WHERE request_id = ? AND status = 'open'")
      .bind(at, requestId),
    db.prepare(
      `INSERT INTO decision_asks (request_id, source, ask, context, tier, tier_reason, status, answer, answered_by, created_at, answered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ).bind(
      requestId, input.source, JSON.stringify(input.ask), JSON.stringify(input.context), input.tier.tier, input.tier.reason,
      input.status, input.answer ?? '', input.answeredBy ?? '', at, input.status === 'open' ? '' : at,
    ),
  ]);
  const id = Number((results[1]?.results as Array<{ id: number }>)[0]?.id);
  if (!Number.isInteger(id) || id <= 0) throw new AppError(500, 'DB_ERROR', 'Không lưu được câu hỏi quyết định.');
  return { id, closed: stale.map((row) => ({ ...row, status: 'closed', answer: 'Đã thay bằng câu hỏi mới hơn.' })) };
}

/** Where cards are posted and redrawn (the Discord adapter); the services only ask for it. */
export interface DecisionCardPort {
  post(env: Env, id: number): Promise<void>;
  refresh(env: Env, row: DecisionRow): Promise<void>;
}
let cards: DecisionCardPort | null = null;
/** Called once by the composition root (src/index.ts); with none set (tests, scripts) nothing is posted. */
export function useDecisionCards(port: DecisionCardPort | null): void { cards = port; }

/** The owner's toast (+ push, + sound when urgent) for an open decision; independent of Discord (RT-0866). */
async function callOwnerFor(env: Env, requestId: number, askId: number, question: string): Promise<void> {
  const request = await env.DB.prepare('SELECT priority, severity FROM requests WHERE id = ?').bind(requestId)
    .first<{ priority: string; severity: string | null }>();
  const urgent = ESCALATION[urgencyOf(request?.priority, request?.severity)].mention;
  await raiseOwnerAlert(env, {
    playbook: urgent ? 'decision_urgent' : 'decision',
    title: `${requestCode(requestId)} cần anh quyết định`,
    detail: question,
    requestId,
    dedupe: `decision:${askId}`,
  });
}

function showCards(ctx: Ctx, id: number, closed: DecisionRow[]): void {
  if (!cards) return;
  for (const row of closed) ctx.defer(cards.refresh(ctx.env, row));
  ctx.defer(cards.post(ctx.env, id));
}

/** Records the answer; false when the ask was no longer open (answered or closed meanwhile). */
export async function markDecision(env: Env, id: number, status: 'answered' | 'closed', answer: string, by: string): Promise<boolean> {
  const done = await env.DB.prepare(
    "UPDATE decision_asks SET status = ?, answer = ?, answered_by = ?, answered_at = ? WHERE id = ? AND status = 'open'",
  ).bind(status, answer.slice(0, 1000), by.slice(0, 200), nowIso(), id).run();
  const changed = (done.meta.changes ?? 0) > 0;
  if (changed) await settleOwnerAlert(env, `decision:${id}`);
  return changed;
}

/**
 * Closes open asks whose request no longer waits on the owner (delivered, cancelled, or the wait was cleared or
 * changed without an answer on the card) and redraws their cards, so no card keeps live buttons for a question nobody
 * is asking any more. Runs on the cron; returns how many asks it closed.
 */
export async function closeStaleDecisions(env: Env): Promise<number> {
  const stale = (await env.DB.prepare(
    `SELECT d.* FROM decision_asks d JOIN requests r ON r.id = d.request_id
     WHERE d.status = 'open' AND (r.status <> 'in_progress' OR COALESCE(r.waiting_on, '') <> 'owner') LIMIT 50`,
  ).all<Record<string, unknown>>()).results.map(shape);
  let closed = 0;
  for (const row of stale) {
    const answer = 'Yêu cầu không còn chờ quyết định này.';
    if (!(await markDecision(env, row.id, 'closed', answer, HUB_ANSWERER))) continue;
    closed += 1;
    if (cards) await cards.refresh(env, { ...row, status: 'closed', answer, answered_by: HUB_ANSWERER });
  }
  return closed;
}

/**
 * Within the hub's autonomy: the hub takes the recommended option at once. The card is posted already answered
 * ("AI hub tự chọn: … vì …") and the request's history says the same; the caller applies the choice.
 */
export async function hubDecides(
  ctx: Ctx, requestId: number, source: DecisionSource, ask: DecisionAsk, context: DecisionContext, tier: TierDecision,
): Promise<string> {
  const choice = recommendedOf(ask).label;
  const recorded = await recordDecision(ctx, requestId, { source, ask, context, tier, status: 'answered', answer: choice, answeredBy: HUB_ANSWERER });
  const line = `AI hub tự chọn: ${choice} vì ${tier.reason}.`;
  await eventStmt(ctx, requestId, 'decision', `${ask.question} ${line}`.slice(0, 2000), nowIso()).run();
  showCards(ctx, recorded.id, recorded.closed);
  return line;
}

/**
 * Outside the hub's autonomy: the request waits on the owner with the ask's labels as its one-tap answers, and the card
 * calls the owner. The row goes in first, so the request card (which reads it) points to the decision card instead of
 * showing a second set of buttons; if the wait cannot be set the row is closed again and the error goes up.
 */
export async function askOwner(
  ctx: Ctx, requestId: number, source: DecisionSource, ask: DecisionAsk, context: DecisionContext, tier: TierDecision, note: string,
): Promise<number> {
  const recorded = await recordDecision(ctx, requestId, { source, ask, context, tier, status: 'open' });
  try {
    await setWaiting(ctx, requestId, { waiting_on: 'owner', note, options: ask.options.map((option) => option.label) }, { decision: true });
  } catch (error) {
    await markDecision(ctx.env, recorded.id, 'closed', 'Không ghi được trạng thái chờ.', HUB_ANSWERER);
    throw error;
  }
  showCards(ctx, recorded.id, recorded.closed);
  for (const row of recorded.closed) ctx.defer(settleOwnerAlert(ctx.env, `decision:${row.id}`));
  ctx.defer(callOwnerFor(ctx.env, requestId, recorded.id, ask.question));
  return recorded.id;
}
