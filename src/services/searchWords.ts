// Search by words (RT-0518 A4). POST /api/search/parse reads one typed sentence with the cheap model ('assist.light') and
// returns the list's own filter fields plus up to six synonyms of the subject words. Nothing the model says is trusted:
// every field is checked against the projects, organisations and enums the caller may see, and what is not known is
// dropped. Cost bound: staff only (a partner gets plain title search without a model call), one answer cached per query
// per Vietnam day, SEARCH_USER_DAY_CALLS calls per person and SEARCH_DAY_CALLS in all per day, on top of the assist
// budget. No key, a spent cap or budget, a failed call or an invalid answer all give HTTP 200 `ok: false` with the plain
// text as `filter.q`, so the box always works.
import { AppError, invalid, type Env } from '../env';
import { PRIORITIES, REQUEST_TYPES, STATE_INFO, STATUSES, progressOf, type WaitingOn } from '../shared';
import { route } from '../ai/models';
import { usageOf } from '../ai/usage';
import type { OpsClient } from '../ai/opsAgent';
import {
  SEARCH_DAYS_MAX, SEARCH_MAX_TOKENS, SEARCH_TERMS_MAX, SEARCH_TERM_LEN, SEARCH_TEXT_MAX, SEARCH_WHY_MAX,
  parseSearchAnswer, searchPrompt, type RawSearchAnswer, type SearchChoices,
} from '../ai/searchPrompt';
import { assertAssistBudget } from './aiAssist';
import { recordUsage } from './aiusage';
import { listOrgs } from './orgs';
import { listProjects } from './admin';
import { casSetting, vnDay } from './todayBox';
import { isStaff, type Ctx } from './context';

/** Model calls per person per Vietnam day, and for everybody; at about 0.0015 USD a call the hub-wide cap is under 0.12 USD a day. */
export const SEARCH_USER_DAY_CALLS = 60;
export const SEARCH_DAY_CALLS = 80;
const DAY_KEY = 'search_ai_day';
const USER_KEY = (id: string): string => `search_ai_user:${id.slice(0, 80)}`;
const CLAIM_ATTEMPTS = 4;
const CACHE_MAX = 200;
const WAITING: readonly string[] = ['', 'owner', 'partner', 'scheduled', 'hub'];

export interface ParsedFilter {
  states?: string[]; project?: string; org?: string; type?: string; tenant?: string; q?: string; priority?: string;
  /** Requests changed in the last N days. */
  updated_days?: number;
}
export type SearchReason = 'role' | 'no_key' | 'budget' | 'rate_limit' | 'day_cap' | 'invalid' | 'failed';
export interface SearchParseResult {
  ok: boolean;
  /** Why the model was not used (when ok is false). */
  reason?: SearchReason;
  /** A short Vietnamese note for the screen when ok is false. */
  note: string;
  filter: ParsedFilter;
  /** Up to SEARCH_TERMS_MAX synonyms of the subject words. */
  terms: string[];
  why: string;
}

const NOTES: Record<SearchReason, string> = {
  role: 'Tìm theo từ khóa trong tiêu đề, mô tả và bình luận.',
  no_key: 'Hub chưa cấu hình khóa AI; đang tìm theo từ khóa.',
  budget: 'Ngân sách AI hôm nay không còn chỗ; đang tìm theo từ khóa.',
  rate_limit: 'Bạn đã dùng hết lượt hiểu câu hôm nay; đang tìm theo từ khóa.',
  day_cap: 'Hub đã dùng hết lượt hiểu câu hôm nay; đang tìm theo từ khóa.',
  invalid: 'AI trả lời không hợp lệ; đang tìm theo từ khóa.',
  failed: 'AI không trả lời được; đang tìm theo từ khóa.',
};

const plain = (text: string, reason: SearchReason): SearchParseResult => ({ ok: false, reason, note: NOTES[reason], filter: { q: text }, terms: [], why: '' });

/** The state tokens the list filter understands, with label and who moves next. */
export function stateChoices(): SearchChoices['states'] {
  const tokens: Array<[string, WaitingOn | '']> = [];
  for (const status of STATUSES) {
    if (status === 'in_progress') for (const waiting of WAITING) tokens.push([`${status}:${waiting}`, waiting as WaitingOn | '']);
    else tokens.push([status, '']);
  }
  return tokens.map(([token, waiting]) => {
    const status = token.split(':')[0]!;
    const info = STATE_INFO[progressOf(status as (typeof STATUSES)[number], waiting).state];
    return { token, label: info.label, actor: info.actor };
  });
}

const clean = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/**
 * The part of the model's answer the caller may use: ids that are in `choices`, enum values, a day count in range and at
 * most SEARCH_TERMS_MAX short terms. Anything else is dropped (never an error), so a hallucinated project or an
 * instruction smuggled into a field simply has no effect.
 */
export function validateParsed(raw: RawSearchAnswer, choices: SearchChoices): { filter: ParsedFilter; terms: string[]; why: string } {
  const filter: ParsedFilter = {};
  const tokens = new Set(choices.states.map((s) => s.token));
  if (Array.isArray(raw.states)) {
    const states = [...new Set(raw.states.filter((s): s is string => typeof s === 'string' && tokens.has(s)))];
    if (states.length) filter.states = states;
  }
  const project = clean(raw.project, 60);
  if (choices.projects.some((p) => p.id === project)) filter.project = project;
  const org = clean(raw.org, 60);
  if (choices.orgs.some((o) => o.id === org)) filter.org = org;
  const type = clean(raw.type, 20);
  if ((REQUEST_TYPES as readonly string[]).includes(type)) filter.type = type;
  const priority = clean(raw.priority, 20);
  if ((PRIORITIES as readonly string[]).includes(priority)) filter.priority = priority;
  if (clean(raw.tenant, 20) === 'platform') filter.tenant = 'platform';
  const q = clean(raw.q, SEARCH_TEXT_MAX);
  if (q) filter.q = q;
  const days = typeof raw.updated_days === 'number' ? Math.trunc(raw.updated_days) : 0;
  if (days >= 1 && days <= SEARCH_DAYS_MAX) filter.updated_days = days;
  const seen = new Set<string>();
  const terms: string[] = [];
  if (Array.isArray(raw.terms)) {
    for (const item of raw.terms) {
      const term = clean(item, SEARCH_TERM_LEN);
      const key = term.toLowerCase();
      if (!term || seen.has(key)) continue;
      seen.add(key);
      terms.push(term);
      if (terms.length === SEARCH_TERMS_MAX) break;
    }
  }
  return { filter, terms, why: clean(raw.why, SEARCH_WHY_MAX) };
}

async function choicesOf(ctx: Ctx): Promise<SearchChoices> {
  const [projects, orgs] = await Promise.all([listProjects(ctx), listOrgs(ctx)]);
  return {
    projects: projects.map((p) => ({ id: p.id, name: p.name })),
    orgs: orgs.map((o) => ({ id: o.id, name: o.name })),
    states: stateChoices(),
  };
}

/** `day#n` counters in the settings table, claimed compare-and-set so two tabs never spend the same call. */
async function claim(env: Env, key: string, day: string, cap: number): Promise<boolean> {
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
    const stored = (await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<string>('value')) ?? null;
    const match = stored ? /^(\d{4}-\d{2}-\d{2})#(\d+)$/.exec(stored) : null;
    const used = match && match[1] === day ? Number(match[2]) : 0;
    if (used >= cap) return false;
    if (await casSetting(env, key, stored, `${day}#${used + 1}`)) return true;
  }
  console.warn(JSON.stringify({ event: 'search_ai_claim_contended', key }));
  return false;
}

/** Gives back one claimed call (compare-and-set; if it is contended the call stays spent, which only errs on the safe side). */
async function release(env: Env, key: string, day: string): Promise<void> {
  const stored = (await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<string>('value')) ?? null;
  const match = stored ? /^(\d{4}-\d{2}-\d{2})#(\d+)$/.exec(stored) : null;
  if (!match || match[1] !== day || Number(match[2]) < 1) return;
  await casSetting(env, key, stored, `${day}#${Number(match[2]) - 1}`);
}

const cache = new Map<string, SearchParseResult>();

/** For tests. */
export const clearSearchCache = (): void => cache.clear();

/** POST /api/search/parse {text}: the sentence as filter fields, or the plain text as `filter.q` with a note. */
export async function parseSearch(ctx: Ctx, client: OpsClient | null, body: Record<string, unknown>, now = Date.now()): Promise<SearchParseResult> {
  const text = typeof body.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : '';
  if (!text) throw invalid('Hãy nhập câu cần tìm.', { text: 'Hãy nhập câu cần tìm.' });
  if (text.length > SEARCH_TEXT_MAX) throw invalid(`Câu tìm tối đa ${SEARCH_TEXT_MAX} ký tự.`, { text: `Tối đa ${SEARCH_TEXT_MAX} ký tự.` });
  if (!isStaff(ctx) || ctx.actor.scope !== undefined) return plain(text, 'role');
  if (!client) return plain(text, 'no_key');
  const { env } = ctx;
  const day = vnDay(now);
  const key = `${day}|${text.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit) return hit;
  try {
    await assertAssistBudget(env, now);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    console.warn(JSON.stringify({ event: 'search_ai_budget', code: error.code }));
    return plain(text, 'budget');
  }
  if (!(await claim(env, USER_KEY(ctx.actor.id), day, SEARCH_USER_DAY_CALLS))) return plain(text, 'rate_limit');
  if (!(await claim(env, DAY_KEY, day, SEARCH_DAY_CALLS))) {
    await release(env, USER_KEY(ctx.actor.id), day); // the hub-wide cap refused: the person keeps the slot
    return plain(text, 'day_cap');
  }
  const choices = await choicesOf(ctx);
  const jobRoute = route(env, 'assist.light');
  const { system, prompt } = searchPrompt(text, choices, day);
  try {
    const response = await client.beta.messages.create({
      model: jobRoute.model, max_tokens: SEARCH_MAX_TOKENS, system, messages: [{ role: 'user', content: prompt }],
    });
    const usage = usageOf(jobRoute.model, response.usage);
    await recordUsage(env, 'assist', usage, jobRoute);
    const answer = response.stop_reason === 'refusal' ? '' : response.content.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
    const raw = parseSearchAnswer(answer);
    console.info(JSON.stringify({ event: 'search_ai', model: jobRoute.model, stop: response.stop_reason, valid: raw !== null, cost: usage.costUsd }));
    if (!raw) return plain(text, 'invalid');
    const parsed = validateParsed(raw, choices);
    // Nothing usable (no field and no term) is as good as an invalid answer.
    if (Object.keys(parsed.filter).length === 0 && parsed.terms.length === 0) return plain(text, 'invalid');
    const result: SearchParseResult = { ok: true, note: '', ...parsed };
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, result);
    return result;
  } catch (error) {
    console.error(JSON.stringify({ event: 'search_ai_failed', error: String(error) }));
    return plain(text, 'failed');
  }
}
