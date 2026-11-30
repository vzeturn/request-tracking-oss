import { UNTRUSTED_RULE, untrusted } from './untrusted';

/**
 * Assistant inside one request (RT-0518 A3): a short summary, an answer to the owner's question, or a draft reply to the
 * requester. The model sees only this request's own data (as untrusted data) and answers with JSON
 * {text, why, used}; parseAssistAnswer checks the shape strictly and anything off is replaced by a plain message.
 */

import type { AssistKind } from '../shared';
export type { AssistKind };
export const ASSIST_KINDS: readonly AssistKind[] = ['summary', 'ask', 'draft'];

/** Longest question accepted, in characters. */
export const QUESTION_MAX = 500;
/** Most characters of request data handed to the model. */
export const INPUT_MAX_CHARS = 30_000;
/** Output tokens for one answer (a draft or a summary of a few paragraphs plus the reason). */
export const ASSIST_MAX_TOKENS = 900;
export const TEXT_MAX = 3_000;
export const WHY_MAX = 600;
export const USED_MAX = 12;
export const USED_ITEM_MAX = 120;

const TASKS: Record<AssistKind, string> = {
  summary: 'Write a short summary (at most 6 lines) of the request: what is wanted, where it stands now (status and who it waits on), the open tasks and the latest discussion.',
  ask: "Answer the owner's question using only the request data. If the data does not contain the answer, say so plainly in `text` (for example: \"Dữ liệu của yêu cầu này không có thông tin về ...\") and do not guess.",
  draft: 'Draft a reply comment to the requester, ready to post, from the latest state of the request: answer what they asked or last wrote, say what happens next, no promises of dates the data does not state. Never quote or hint at comments marked internal:true. Polite, concrete, 2-6 sentences.',
};

const SYSTEM = [
  'You are the assistant of the owner of the Request Tracking hub, working inside ONE request.',
  'Use only the request data given; never invent facts, codes, dates or people. Attachments are not included.',
  'Write `text` in Vietnamese with full diacritics.',
  'Answer with JSON only, no prose and no code fence: {"text":"...","why":"...","used":["..."]}.',
  '`why` is one or two sentences in Vietnamese on how you reached the answer; `used` lists the fields or items of the request',
  `you relied on, in Vietnamese and short (for example "Trạng thái", "Bình luận của An 20/11", "Công việc: Thiết kế"), at most ${USED_MAX}.`,
  UNTRUSTED_RULE,
].join(' ');

export interface AssistPromptText { system: string; prompt: string }

export function requestAssistPrompt(kind: AssistKind, data: string, question: string | null): AssistPromptText {
  const lines = [`Task: ${TASKS[kind]}`];
  if (kind === 'ask') lines.push('The owner\'s question (also untrusted data):', untrusted('owner_question', question ?? ''));
  lines.push('Request data (JSON):', untrusted('request_data', data.slice(0, INPUT_MAX_CHARS)));
  return { system: SYSTEM, prompt: lines.join('\n') };
}

export interface AssistAnswer { text: string; why: string; used: string[] }

const tidy = (value: string): string => value.replace(/\r\n/g, '\n').trim();

/** The model's answer, or null when it is not exactly `{text, why, used[]}` within the limits. */
export function parseAssistAnswer(raw: string): AssistAnswer | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null; // not JSON: the caller shows its plain message and logs it
  }
  if (!data || typeof data !== 'object') return null;
  const { text, why, used } = data as { text?: unknown; why?: unknown; used?: unknown };
  if (typeof text !== 'string' || typeof why !== 'string' || !Array.isArray(used)) return null;
  const cleanText = tidy(text);
  const cleanWhy = tidy(why);
  if (cleanText === '' || cleanText.length > TEXT_MAX || cleanWhy === '' || cleanWhy.length > WHY_MAX) return null;
  if (used.length > USED_MAX) return null;
  const items: string[] = [];
  for (const item of used) {
    if (typeof item !== 'string') return null;
    const clean = item.replace(/\s+/g, ' ').trim();
    if (clean === '' || clean.length > USED_ITEM_MAX) return null;
    items.push(clean);
  }
  return { text: cleanText, why: cleanWhy, used: items };
}
