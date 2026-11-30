// Keyword search over requests (RT-1688, ADR 0174): how typed text becomes an FTS5 MATCH expression. Pure, no I/O.
// User text is never spliced into MATCH as typed: it is folded, cut into letter/digit tokens, and every token is sent as
// a quoted FTS5 string inside one bound parameter, so quotes, operators (AND OR NOT NEAR), column filters, ^ and * typed
// by a person are only ever separators or ordinary words.
import { fold } from './chatKnowledge';

/** The FTS5 index of migration 0153 and the columns a title hit means. */
export const FTS_TABLE = 'requests_fts';
const TITLE_COLUMNS = '{code title}';
/** Tokens of one typed text that are searched, and the longest one. */
const FTS_MAX_TOKENS = 12;
const TOKEN_MAX = 40;

/** bm25 weights in column order: code, title, description, business_reason, current_behavior, expected_behavior, steps_to_reproduce, acceptance_criteria, solution, result. */
export const FTS_WEIGHTS = [10, 8, 3, 1, 1, 1, 1, 1, 2, 2] as const;

/** `r.id IN (...)` over the index; binds one MATCH expression. */
export const FTS_ID_IN = `r.id IN (SELECT rowid FROM ${FTS_TABLE} WHERE ${FTS_TABLE} MATCH ?)`;

/** The same fold the index applies (marks stripped, đ → d, lower case), so both sides of a match agree. */
const foldText = (text: string): string => fold(text);

/** The folded letter/digit tokens of a text, in order (at most FTS_MAX_TOKENS). */
export function searchTokens(text: string): string[] {
  return foldText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((t) => t.slice(0, TOKEN_MAX)).slice(0, FTS_MAX_TOKENS);
}

/** True when the text ends inside a word, so its last token is still being typed and matches as a prefix. */
export const endsInWord = (text: string): boolean => /[\p{L}\p{N}]$/u.test(text);

const quoted = (token: string): string => `"${token.replace(/"/g, '""')}"`;

/**
 * One typed text as an FTS5 expression: every token must match ('all', the default) or any of them ('any'); the last
 * token matches as a prefix when `prefix` is set. Null when the text has no searchable token.
 */
export function ftsPhrase(text: string, opts: { prefix?: boolean; mode?: 'all' | 'any' } = {}): string | null {
  const tokens = searchTokens(text);
  if (tokens.length === 0) return null;
  const parts = tokens.map((t, i) => (opts.prefix && i === tokens.length - 1 ? `${quoted(t)}*` : quoted(t)));
  return parts.join(opts.mode === 'any' ? ' OR ' : ' ');
}

export interface ListWord { text: string; prefix: boolean }
export interface ListMatch {
  /** MATCH over every indexed column, and over the code and title only (the list's "title hit first" rank). */
  all: string; title: string;
  /** Per word: true when the index covers it (false: no searchable token, the caller keeps its LIKE clause). */
  used: boolean[];
}

/** The list filter's words (typed text and synonyms) as one expression: a request matches when any word matches. */
export function ftsListMatch(words: readonly ListWord[]): ListMatch | null {
  const phrases = words.map((w) => ftsPhrase(w.text, { prefix: w.prefix }));
  const groups = phrases.filter((p): p is string => p !== null).map((p) => `(${p})`);
  if (groups.length === 0) return null;
  const all = groups.join(' OR ');
  return { all, title: `${TITLE_COLUMNS} : (${all})`, used: phrases.map((p) => p !== null) };
}

/** True for an error of the index itself (missing table after a drop, an expression FTS5 refuses): the caller falls back to LIKE. */
export const isFtsError = (error: unknown): boolean => /requests_fts|fts5/i.test(String((error as { message?: unknown } | null)?.message ?? error));

interface Folded { text: string; at: number[] }

/** The folded text with, for each folded character, the index of the original character it came from. */
function foldWithMap(text: string): Folded {
  let out = '';
  const at: number[] = [];
  for (let i = 0; i < text.length;) {
    const ch = String.fromCodePoint(text.codePointAt(i) ?? 0);
    const folded = foldText(ch);
    for (let k = 0; k < folded.length; k += 1) at.push(i);
    out += folded;
    i += ch.length;
  }
  return { text: out, at };
}

const SNIPPET_BEFORE = 40;
const SNIPPET_CHARS = 180;

/**
 * A short excerpt of the first text that holds one of the tokens (at a word start), in the ORIGINAL spelling (the
 * index stores a folded copy, so SQL snippet() would show "d" for "đ"). Falls back to the head of the first non-empty text.
 */
export function snippetOf(texts: readonly string[], tokens: readonly string[]): string {
  const clean = texts.map((t) => t.normalize('NFC').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const cut = (text: string, from: number): string => {
    const start = Math.max(0, from - SNIPPET_BEFORE);
    const end = Math.min(text.length, start + SNIPPET_CHARS);
    return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
  };
  if (tokens.length > 0) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${tokens.map((t) => t.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean).join('|')})`, 'u');
    for (const text of clean) {
      const folded = foldWithMap(text);
      const hit = re.exec(folded.text);
      if (hit) return cut(text, folded.at[hit.index] ?? 0);
    }
  }
  return clean[0] ? cut(clean[0], 0) : '';
}
