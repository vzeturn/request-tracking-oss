import { PRIORITIES, REQUEST_TYPES } from '../shared';
import { UNTRUSTED_RULE, untrusted } from './untrusted';

/**
 * Search by words (RT-0518 A4): the cheap model turns a sentence typed in the request list ("yêu cầu gấp của shop-api đang
 * chờ tôi") into the list's own filter fields and adds a few synonyms or Vietnamese/English variants of the keywords. It
 * only proposes; searchWords.ts keeps every field that names something the caller may see and drops the rest.
 */

export const SEARCH_TEXT_MAX = 200;
export const SEARCH_MAX_TOKENS = 500;
/** Most extra terms accepted from the model. */
export const SEARCH_TERMS_MAX = 6;
export const SEARCH_TERM_LEN = 40;
export const SEARCH_WHY_MAX = 200;
export const SEARCH_DAYS_MAX = 365;

/** What the model may pick from; all of it is already limited to what the caller can see. */
export interface SearchChoices {
  projects: Array<{ id: string; name: string }>;
  orgs: Array<{ id: string; name: string }>;
  /** `status` or `status:waiting_on` tokens with the label and who moves next. */
  states: Array<{ token: string; label: string; actor: string }>;
}

/** The model's raw proposal, every field still untrusted. */
export interface RawSearchAnswer {
  states?: unknown; project?: unknown; org?: unknown; type?: unknown; tenant?: unknown; q?: unknown; priority?: unknown;
  updated_days?: unknown; terms?: unknown; why?: unknown;
}

const SYSTEM = [
  'You turn one sentence typed in the search box of a request tracker into filter fields. The user writes Vietnamese or English.',
  'Answer with JSON only, no prose: {"states":[],"project":"","org":"","type":"","tenant":"","q":"","priority":"","updated_days":0,"terms":[],"why":""}.',
  'Use only values from the lists you are given: "states" tokens, "project" id, "org" id, "type" and "priority" values; leave a field empty when',
  'the sentence does not say it. "tenant" is only "platform" (requests for the whole platform) or empty. "gấp"/"khẩn" means priority urgent;',
  '"đang chờ tôi" means the states whose actor is "owner". "q" holds the remaining subject words (not the words already turned into a field).',
  '"updated_days" is how many days back the sentence asks for (tuần này = 7, hôm nay = 1, tháng này = 30), else 0.',
  `"terms" are at most ${SEARCH_TERMS_MAX} synonyms or Vietnamese/English variants of the subject words, each one to three words, no filters.`,
  `"why" is one short Vietnamese sentence (at most ${SEARCH_WHY_MAX} characters) saying how you read the sentence.`,
  UNTRUSTED_RULE,
].join(' ');

export interface SearchPromptText { system: string; prompt: string }

export function searchPrompt(text: string, choices: SearchChoices, today: string): SearchPromptText {
  const lists = { projects: choices.projects, orgs: choices.orgs, states: choices.states, types: REQUEST_TYPES, priorities: PRIORITIES };
  return {
    system: SYSTEM,
    prompt: [
      `Today (Vietnam time): ${today}. Choices (JSON):`,
      untrusted('search_choices', JSON.stringify(lists)),
      'The sentence to read:',
      untrusted('search_text', text),
    ].join('\n'),
  };
}

/** The JSON object in the model's text, or null when there is none. */
export function parseSearchAnswer(text: string): RawSearchAnswer | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const data: unknown = JSON.parse(text.slice(start, end + 1));
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as RawSearchAnswer) : null;
  } catch {
    return null; // not JSON: the caller falls back to plain search and logs it
  }
}
