// "Hôm nay" box (RT-0518 A2): up to five open requests that most need the owner today. The candidates and their facts
// come from code (deterministic score below); the cheap model only re-orders them and writes one line each
// (src/ai/todayPrompt.ts). Cost bound: one model call per Vietnam day plus at most REFRESH_LIMIT owner refreshes, on
// the existing 'assist.light' job (cheap tier) under the assist and hub-wide budgets. No key, a failed call, a budget
// refusal or an answer that fails validation all give the rule order with a code-written reason, so the box always works.
// The day's ranking and the owner's edits (moves, dismissals) live in the `settings` table under SETTING_KEY.
import { AppError, forbidden, invalid, notFound, nowIso, type Env } from '../env';
import { STATE_INFO, TERMINAL_STATUSES, parseRequestCode, progressOf, requestCode, type Status, type WaitingOn } from '../shared';
import { route } from '../ai/models';
import { usageOf } from '../ai/usage';
import type { OpsClient } from '../ai/opsAgent';
import { TODAY_MAX, TODAY_MAX_TOKENS, parseTodayAnswer, todayPrompt, type TodayCandidate } from '../ai/todayPrompt';
import { assertAssistBudget } from './aiAssist';
import { recordUsage } from './aiusage';
import { scopedOrg, type Ctx } from './context';

export const SETTING_KEY = 'today_box';
/**
 * Claim keys, compare-and-set: `day@epoch ms` for the day's first ranking, `day#n` for the n-th owner refresh (the one
 * count of refreshes), so two tabs never pay for the same call.
 */
export const CLAIM_KEY = 'today_box_claim';
export const REFRESH_CLAIM_KEY = 'today_box_refresh_claim';
/** A day claim older than this is taken as abandoned (its isolate died mid-call). */
const CLAIM_HOLD_MS = 120_000;
/** Read-modify-write attempts on the state before giving up with 409. */
const STATE_ATTEMPTS = 5;
/** Owner refreshes per Vietnam day, each with at most one model call. */
export const REFRESH_LIMIT = 3;
/** Candidates handed to the model. */
export const CANDIDATE_LIMIT = 12;
/** Open requests read at most, the owner's turn and higher priority first (bounds a runaway table; the box needs a dozen). */
const MAX_OPEN_ROWS = 500;
const DAY_MS = 86_400_000;
const VN_MS = 7 * 3_600_000;
const STALE_CAP_DAYS = 14;

export type TodayAction = 'up' | 'down' | 'dismiss';
const ACTIONS: readonly TodayAction[] = ['up', 'down', 'dismiss'];

export interface OpenRow {
  id: number; title: string; project_id: string; status: Status; priority: string; severity: string | null;
  waiting_on: string; planned_date: string | null; told_planned_date: string | null; desired_date: string | null;
  unblocker: number; waiting_blocked_by: number | null; updated_at: string;
}

export interface Scored { row: OpenRow; score: number; facts: string[] }

interface StoredItem { id: number; reason: string; facts: string[]; by: 'ai' | 'rule' }
export interface TodayState {
  day: string; generated_at: string; source: 'ai' | 'rule'; note: string;
  items: StoredItem[]; refreshes: number; order: number[] | null; dismissed: number[];
}

export interface TodayItem {
  id: number; code: string; title: string; project_id: string; status: Status; priority: string; waiting_on: string;
  reason: string; facts: string[]; by: 'ai' | 'rule';
}
export interface TodayView {
  day: string; generated_at: string; source: 'ai' | 'rule'; note: string;
  items: TodayItem[]; refreshes_left: number; dismissed: number;
}

/** Calendar day (YYYY-MM-DD) in Vietnam time. */
export const vnDay = (now: number): string => new Date(now + VN_MS).toISOString().slice(0, 10);
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);
const ddmm = (day: string): string => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** Score and facts of one open request; pure, so the order is the same for the same data and time. */
export function scoreRow(row: OpenRow, now: number): Scored {
  const facts: string[] = [];
  let score = 0;
  const actor = STATE_INFO[progressOf(row.status, (row.waiting_on || '') as WaitingOn | '').state].actor;
  if (actor === 'owner') {
    score += 40;
    facts.push(row.status === 'submitted' ? 'Đang chờ bạn duyệt' : 'Đang chờ bạn quyết định');
  } else if (actor === 'partner') score -= 10;
  if (row.priority === 'urgent') { score += 30; facts.push('Ưu tiên khẩn cấp'); }
  else if (row.priority === 'high') { score += 15; facts.push('Ưu tiên cao'); }
  if (row.severity === 'critical' || row.severity === 'blocker') { score += 20; facts.push('Mức nghiêm trọng cao'); }
  const today = vnDay(now);
  const promised = row.told_planned_date || row.planned_date;
  const due = promised || row.desired_date;
  if (due && /^\d{4}-\d{2}-\d{2}/.test(due)) {
    const left = Math.round((dayMs(due.slice(0, 10)) - dayMs(today)) / DAY_MS);
    const what = promised ? 'ngày hẹn' : 'ngày mong muốn';
    if (left < 0) { score += 25; facts.push(`Quá ${what} ${ddmm(due)}`); }
    else if (left <= 1) { score += 15; facts.push(`Sát ${what} ${ddmm(due)}`); }
  }
  if (row.unblocker === 1) { score += 15; facts.push('Gỡ chặn cho việc khác'); }
  if (row.waiting_blocked_by) facts.push(`Đang chờ ${requestCode(row.waiting_blocked_by)}`);
  const updated = Date.parse(row.updated_at);
  const quiet = Number.isNaN(updated) ? 0 : Math.floor((now - updated) / DAY_MS);
  if (quiet >= 1) {
    score += Math.min(quiet, STALE_CAP_DAYS) * 2;
    if (quiet >= 3) facts.push(`${quiet} ngày chưa cập nhật`);
  }
  return { row, score, facts };
}

/** The top candidates: highest score first, then the older code. */
export function pickCandidates(rows: readonly OpenRow[], now: number, limit = CANDIDATE_LIMIT): Scored[] {
  return rows.map((row) => scoreRow(row, now)).sort((a, b) => b.score - a.score || a.row.id - b.row.id).slice(0, limit);
}

/** The reason the box shows when the order comes from the rules. */
export function ruleReason(s: Scored): string {
  return s.facts.length ? s.facts.slice(0, 2).join(' · ') : 'Yêu cầu đang mở cần theo dõi';
}

const toCandidate = (s: Scored): TodayCandidate => ({
  code: requestCode(s.row.id), title: s.row.title, status: s.row.status, priority: s.row.priority, waiting_on: s.row.waiting_on,
  planned_date: s.row.told_planned_date || s.row.planned_date, desired_date: s.row.desired_date, updated_at: s.row.updated_at,
  facts: s.facts, score: s.score,
});

const ruleItems = (list: readonly Scored[]): StoredItem[] => list.map((s) => ({ id: s.row.id, reason: ruleReason(s), facts: s.facts, by: 'rule' }));

/** AI picks first (in the model's order), then the remaining candidates by rule, so a dismissal is backfilled. */
export function mergePicks(list: readonly Scored[], picks: ReadonlyArray<{ code: string; reason: string }>): StoredItem[] {
  const byCode = new Map(list.map((s) => [requestCode(s.row.id), s]));
  const chosen: StoredItem[] = picks.map((p) => {
    const s = byCode.get(p.code)!; // parseTodayAnswer only returns codes from `list`
    return { id: s.row.id, reason: p.reason, facts: s.facts, by: 'ai' };
  });
  const taken = new Set(chosen.map((c) => c.id));
  return [...chosen, ...ruleItems(list.filter((s) => !taken.has(s.row.id)))];
}

async function openRows(env: Env): Promise<OpenRow[]> {
  const terminal = TERMINAL_STATUSES.map(() => '?').join(', ');
  const { results } = await env.DB.prepare(
    `SELECT id, title, project_id, status, priority, severity, waiting_on, planned_date, told_planned_date, desired_date,
            unblocker, waiting_blocked_by, updated_at
     FROM requests WHERE status NOT IN (${terminal}) AND merged_into IS NULL 
     ORDER BY CASE WHEN status = 'submitted' OR waiting_on = 'owner' THEN 0 ELSE 1 END,
              CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, updated_at ASC LIMIT ?`,
  ).bind(...TERMINAL_STATUSES, MAX_OPEN_ROWS).all<OpenRow>();
  return results;
}

/** The model's order, or null (with the reason logged) when it cannot or may not be used. */
async function aiPicks(env: Env, client: OpsClient | null, list: readonly Scored[], day: string, now: number): Promise<{ picks: Array<{ code: string; reason: string }> | null; note: string }> {
  if (!client) return { picks: null, note: 'Hub chưa cấu hình khóa AI.' };
  try {
    await assertAssistBudget(env, now);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    console.warn(JSON.stringify({ event: 'today_box_budget', code: error.code, message: error.message }));
    return { picks: null, note: 'Ngân sách AI hôm nay không còn chỗ.' };
  }
  const jobRoute = route(env, 'assist.light');
  const { system, prompt } = todayPrompt(list.map(toCandidate), day);
  try {
    const response = await client.beta.messages.create({
      model: jobRoute.model, max_tokens: TODAY_MAX_TOKENS, system, messages: [{ role: 'user', content: prompt }],
    });
    const usage = usageOf(jobRoute.model, response.usage);
    await recordUsage(env, 'assist', usage, jobRoute);
    const text = response.stop_reason === 'refusal' ? '' : response.content.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
    const picks = parseTodayAnswer(text, list.map((s) => requestCode(s.row.id)));
    console.info(JSON.stringify({ event: 'today_box_ai', model: jobRoute.model, stop: response.stop_reason, valid: picks !== null, cost: usage.costUsd }));
    if (!picks) return { picks: null, note: 'Câu trả lời của AI không hợp lệ.' };
    return { picks, note: '' };
  } catch (error) {
    console.error(JSON.stringify({ event: 'today_box_ai_failed', error: String(error) }));
    return { picks: null, note: 'AI không trả lời được.' };
  }
}

async function rank(env: Env, client: OpsClient | null, now: number, useAi: boolean): Promise<Pick<TodayState, 'items' | 'source' | 'note' | 'generated_at'>> {
  const list = pickCandidates(await openRows(env), now);
  if (list.length === 0) return { items: [], source: 'rule', note: '', generated_at: new Date(now).toISOString() };
  const { picks, note } = useAi ? await aiPicks(env, client, list, vnDay(now), now) : { picks: null, note: '' };
  return {
    items: picks ? mergePicks(list, picks) : ruleItems(list), source: picks ? 'ai' : 'rule', note,
    generated_at: new Date(now).toISOString(),
  };
}

function parseState(raw: string | null): TodayState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as TodayState;
    return value && typeof value.day === 'string' && Array.isArray(value.items) ? value : null;
  } catch (error) {
    console.error(JSON.stringify({ event: 'today_box_state_unreadable', error: String(error) }));
    return null;
  }
}

/** A setting's stored value, null when the row is missing (unlike getSetting, which gives '' for both). */
async function readRaw(env: Env, key: string): Promise<string | null> {
  return (await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<string>('value')) ?? null;
}

/**
 * Compare-and-set: writes `value` only while the setting still holds `expected` (null = the row is missing). Every
 * write of the box state and its claims goes through here, so a writer that read an older value never overwrites a
 * newer one: it re-reads and tries again, or gives up.
 */
export async function casSetting(env: Env, key: string, expected: string | null, value: string): Promise<boolean> {
  const result = expected === null
    ? await env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING').bind(key, value, nowIso()).run()
    : await env.DB.prepare('UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?').bind(value, nowIso(), key, expected).run();
  return (result.meta.changes ?? 0) > 0;
}

/** Tries a read-modify-write of the state a few times; `change` returns the next state or a view to answer with. */
async function updateState(env: Env, change: (state: TodayState | null) => Promise<TodayState | TodayView>): Promise<TodayView> {
  for (let attempt = 0; attempt < STATE_ATTEMPTS; attempt += 1) {
    const raw = await readRaw(env, SETTING_KEY);
    const next = await change(parseState(raw));
    if (!('order' in next)) return next; // a view: nothing to write
    if (await casSetting(env, SETTING_KEY, raw, JSON.stringify(next))) return viewOf(env, next);
  }
  console.warn(JSON.stringify({ event: 'today_box_write_contended', attempts: STATE_ATTEMPTS }));
  throw new AppError(409, 'TODAY_BUSY', 'Hộp Hôm nay vừa được đổi ở nơi khác; thử lại.');
}

/** Refreshes used on `day`, from the refresh claim (`day#n`); the claim is the one count, never the state. */
function refreshesUsed(claim: string | null, day: string): number {
  const match = claim ? /^(\d{4}-\d{2}-\d{2})#(\d+)$/.exec(claim) : null;
  return match && match[1] === day ? Number(match[2]) : 0;
}

/** Whether a day claim (`day@epoch ms`) is still held: same day and younger than CLAIM_HOLD_MS (a dead isolate lets go). */
function claimHeld(claim: string | null, day: string, now: number): boolean {
  const match = claim ? /^(\d{4}-\d{2}-\d{2})@(\d+)$/.exec(claim) : null;
  return !!match && match[1] === day && now - Number(match[2]) < CLAIM_HOLD_MS;
}

/** Stored items in the owner's order (moved ones first in that order), without dismissed ones. */
function ordered(state: TodayState): StoredItem[] {
  const gone = new Set(state.dismissed);
  const items = state.items.filter((i) => !gone.has(i.id));
  if (!state.order) return items;
  const at = new Map(state.order.map((id, i) => [id, i]));
  return items
    .map((item, i) => ({ item, key: at.get(item.id) ?? state.order!.length + i })) // non-null: checked just above
    .sort((a, b) => a.key - b.key)
    .map((x) => x.item);
}

/**
 * The box as shown: current titles and states, closed or merged requests left out, at most TODAY_MAX. `org` (a capture
 * session's organisation) keeps only that organisation's requests and drops the hub-wide AI note.
 */
async function viewOf(env: Env, state: TodayState, org: string | null = null): Promise<TodayView> {
  const items = ordered(state);
  const ids = items.map((i) => i.id);
  const rows = new Map<number, OpenRow>();
  if (ids.length) {
    const { results } = await env.DB.prepare(
      `SELECT r.id, r.title, r.project_id, r.status, r.priority, r.waiting_on, r.merged_into, COALESCE(p.org, '') AS org
         FROM requests r LEFT JOIN projects p ON p.id = r.project_id WHERE r.id IN (${ids.map(() => '?').join(', ')})`,
    ).bind(...ids).all<OpenRow & { merged_into: number | null; org: string }>();
    for (const r of results) {
      if (TERMINAL_STATUSES.includes(r.status) || r.merged_into != null) continue;
      if (org !== null && r.org !== org) continue;
      rows.set(r.id, r);
    }
  }
  const shown = items.filter((i) => rows.has(i.id)).slice(0, TODAY_MAX).map((i): TodayItem => {
    const r = rows.get(i.id)!; // filtered on rows.has just above
    return {
      id: i.id, code: requestCode(i.id), title: r.title, project_id: r.project_id, status: r.status, priority: r.priority,
      waiting_on: r.waiting_on, reason: i.reason, facts: i.facts, by: i.by,
    };
  });
  const used = refreshesUsed(await readRaw(env, REFRESH_CLAIM_KEY), state.day);
  return {
    day: state.day, generated_at: state.generated_at, source: state.source, note: org === null ? state.note : '', items: shown,
    refreshes_left: Math.max(0, REFRESH_LIMIT - used), dismissed: state.dismissed.length,
  };
}

const ownerOnly = (ctx: Ctx): void => {
  if (ctx.actor.kind !== 'owner') throw forbidden();
};

/**
 * GET /api/today: the day's box. The first read of a Vietnam day claims the day and ranks it (one model call at most);
 * a reader that finds the day claimed by a call still in flight shows the rule order without saving it, so it can
 * never overwrite the AI ranking or an edit. A claimant that fails lets the day go, so the next read ranks it.
 */
export async function todayView(ctx: Ctx, client: OpsClient | null, now = Date.now()): Promise<TodayView> {
  ownerOnly(ctx);
  const { env } = ctx;
  const day = vnDay(now);
  const raw = await readRaw(env, SETTING_KEY);
  const state = parseState(raw);
  // A capture session (page shot, RT-0193) is read only and sees only its request's organisation (scopedOrg): the day's
  // box or the rule order, filtered to that organisation; it never calls the model or saves.
  const org = ctx.actor.scope !== undefined ? scopedOrg(ctx) ?? '' : null;
  if (state && state.day === day) return viewOf(env, state, org);
  if (org !== null) return viewOf(env, { day, ...(await rank(env, null, now, false)), refreshes: 0, order: null, dismissed: [] }, org);
  const claim = await readRaw(env, CLAIM_KEY);
  const mine = `${day}@${now}`;
  const claimed = !claimHeld(claim, day, now) && await casSetting(env, CLAIM_KEY, claim, mine);
  if (!claimed) {
    const ranked = await rank(env, client, now, false);
    return viewOf(env, { day, ...ranked, refreshes: 0, order: null, dismissed: [] });
  }
  try {
    const ranked = await rank(env, client, now, true);
    const fresh: TodayState = { day, ...ranked, refreshes: 0, order: null, dismissed: [] };
    if (await casSetting(env, SETTING_KEY, raw, JSON.stringify(fresh))) return viewOf(env, fresh);
    // Someone wrote the day meanwhile (an owner refresh): theirs is newer, show it.
    const newer = parseState(await readRaw(env, SETTING_KEY));
    return viewOf(env, newer && newer.day === day ? newer : fresh);
  } catch (error) {
    await casSetting(env, CLAIM_KEY, mine, claim ?? '');
    throw error;
  }
}

/**
 * POST /api/today/refresh: ranks again (at most REFRESH_LIMIT a day); dismissals stay, manual moves are reset. The
 * refresh count lives in the claim (`day#n`, compare-and-set), so two tabs pay for one call and a stale state write
 * can neither give back a refresh nor lock the owner out; a refresh that fails hands its number back.
 */
export async function refreshToday(ctx: Ctx, client: OpsClient | null, now = Date.now()): Promise<TodayView> {
  ownerOnly(ctx);
  const { env } = ctx;
  const day = vnDay(now);
  const claim = await readRaw(env, REFRESH_CLAIM_KEY);
  const used = refreshesUsed(claim, day);
  if (used >= REFRESH_LIMIT) throw new AppError(429, 'TODAY_REFRESH_LIMIT', `Hôm nay đã làm mới ${REFRESH_LIMIT} lần; mai làm mới tiếp.`);
  const mine = `${day}#${used + 1}`;
  if (!(await casSetting(env, REFRESH_CLAIM_KEY, claim, mine))) {
    throw new AppError(409, 'TODAY_REFRESH_BUSY', 'Đang làm mới ở một tab khác, thử lại sau giây lát.');
  }
  try {
    const ranked = await rank(env, client, now, true);
    return await updateState(env, async (current) => {
      const today = current && current.day === day ? current : null;
      return { day, ...ranked, refreshes: used + 1, order: null, dismissed: today?.dismissed ?? [] };
    });
  } catch (error) {
    const released = await casSetting(env, REFRESH_CLAIM_KEY, mine, claim ?? '');
    console.error(JSON.stringify({ event: 'today_box_refresh_failed', released, error: String(error) }));
    throw error;
  }
}

export interface TodayEdit { id: number; action: TodayAction }

export function parseTodayEdit(body: Record<string, unknown>): TodayEdit {
  const id = typeof body.code === 'string' ? parseRequestCode(body.code) : null;
  if (!id || id <= 0) throw invalid('Mã yêu cầu không hợp lệ.', { code: 'Mã yêu cầu không hợp lệ.' });
  if (typeof body.action !== 'string' || !(ACTIONS as readonly string[]).includes(body.action)) {
    throw invalid('Thao tác phải là up, down hoặc dismiss.', { action: 'Thao tác không hợp lệ.' });
  }
  return { id, action: body.action as TodayAction };
}

/** POST /api/today/edit: move one shown suggestion up or down, or drop it from today's box. Kept for the day. */
export async function editToday(ctx: Ctx, body: Record<string, unknown>, now = Date.now()): Promise<TodayView> {
  ownerOnly(ctx);
  const edit = parseTodayEdit(body);
  const day = vnDay(now);
  return updateState(ctx.env, async (state) => {
    if (!state || state.day !== day) throw new AppError(409, 'TODAY_STALE', 'Danh sách hôm nay chưa có hoặc đã sang ngày mới; tải lại trang.');
    const shown = (await viewOf(ctx.env, state)).items.map((i) => i.id);
    const at = shown.indexOf(edit.id);
    if (at < 0) throw notFound('Yêu cầu này không có trong hộp Hôm nay.');
    if (edit.action === 'dismiss') return { ...state, dismissed: [...state.dismissed, edit.id] };
    const to = edit.action === 'up' ? at - 1 : at + 1;
    if (to < 0 || to >= shown.length) return viewOf(ctx.env, state);
    [shown[at], shown[to]] = [shown[to]!, shown[at]!]; // both indexes are inside `shown`
    return { ...state, order: shown };
  });
}
