import { UNTRUSTED_RULE, untrusted } from './untrusted';

/**
 * "Hôm nay" box (RT-0518 A2): the cheap model re-orders a short list of open requests the hub already picked by rule
 * and writes one line on why each needs the owner today. It never adds requests; the answer is checked strictly
 * (parseTodayAnswer) and anything off falls back to the rule order.
 */

/** Most suggestions the box shows. */
export const TODAY_MAX = 5;
/** Longest reason accepted from the model, in characters. */
export const TODAY_REASON_MAX = 140;
/** Output tokens for the answer: five short lines of JSON. */
export const TODAY_MAX_TOKENS = 600;

/** What the model sees of one candidate: no requester name or e-mail, no description. */
export interface TodayCandidate {
  code: string;
  title: string;
  status: string;
  priority: string;
  waiting_on: string;
  planned_date: string | null;
  desired_date: string | null;
  updated_at: string;
  /** Facts the hub computed (Vietnamese, short). */
  facts: string[];
  /** Rule score; higher = more pressing by rule. */
  score: number;
}

export interface TodayPick { code: string; reason: string }

const SYSTEM = [
  'You help the owner of the Request Tracking hub plan the day.',
  `You get up to a dozen open requests the hub picked by rule, each with facts and a rule score. Choose at most ${TODAY_MAX}`,
  `(exactly ${TODAY_MAX} when there are that many) that most need the owner's attention today and order them, most pressing first.`,
  'Weigh: the owner must act (waiting on the owner, waiting for approval), overdue or near promised dates, urgent or high',
  'priority, work that unblocks other work, and long silence. Use only codes from the list; never invent one.',
  `For each, write one reason in Vietnamese with full diacritics, at most ${TODAY_REASON_MAX} characters, from the facts given.`,
  'Answer with JSON only, no prose: {"items":[{"code":"RT-0001","reason":"..."}]}.',
  UNTRUSTED_RULE,
].join(' ');

export interface TodayPromptText { system: string; prompt: string }

export function todayPrompt(candidates: readonly TodayCandidate[], day: string): TodayPromptText {
  return {
    system: SYSTEM,
    prompt: [
      `Today (Vietnam time): ${day}. Candidates (JSON):`,
      untrusted('today_candidates', JSON.stringify(candidates)),
    ].join('\n'),
  };
}

/**
 * The model's picks, or null when the answer is not exactly what was asked: JSON with 1..TODAY_MAX items, each a
 * known code (once) and a non-empty reason of at most TODAY_REASON_MAX characters. One bad item rejects the answer.
 */
export function parseTodayAnswer(text: string, codes: readonly string[]): TodayPick[] | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data: unknown;
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null; // not JSON: the caller falls back to the rule order and logs it
  }
  const items = data && typeof data === 'object' ? (data as { items?: unknown }).items : undefined;
  if (!Array.isArray(items) || items.length === 0 || items.length > TODAY_MAX) return null;
  const known = new Set(codes);
  const seen = new Set<string>();
  const picks: TodayPick[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') return null;
    const { code, reason } = item as { code?: unknown; reason?: unknown };
    if (typeof code !== 'string' || typeof reason !== 'string') return null;
    const cleanCode = code.trim().toUpperCase();
    const cleanReason = reason.replace(/\s+/g, ' ').trim();
    if (!known.has(cleanCode) || seen.has(cleanCode)) return null;
    if (cleanReason === '' || cleanReason.length > TODAY_REASON_MAX) return null;
    seen.add(cleanCode);
    picks.push({ code: cleanCode, reason: cleanReason });
  }
  return picks;
}
