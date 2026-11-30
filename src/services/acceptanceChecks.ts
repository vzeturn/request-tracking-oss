import { criteriaOf } from '../evidenceItems';

/**
 * Acceptance criteria as runnable checks (RT-1050 slice D, ADR 0136). Pure: text in, check specs out, no I/O.
 *
 * Extraction is deterministic and conservative: a criterion yields a check only when a sentence names a target on the
 * project's own host (an absolute https URL or a `/path`) AND a verifiable expectation (a status code, a quoted text, an
 * aggregate with an operator). Everything else is returned as `unchecked` with a reason; nothing is silently dropped.
 * Negation is read per clause ("không phải 404", "must not contain "Error""), never across sentences.
 */

export const CHECK_KINDS = ['http_probe', 'playwright', 'dl_agent_aggregate'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
export const MAX_CHECKS = 40;
export const MAX_TEXT = 200;

export interface HttpProbeSpec {
  method: 'GET' | 'HEAD';
  url: string;
  /** null: no status expectation. `negate_status` flips it (status must NOT be this). */
  expect_status: number | null;
  negate_status: boolean;
  /** '' : no body expectation. `negate_body` flips it (body must NOT contain this). */
  expect_body_contains: string;
  negate_body: boolean;
}
export interface PlaywrightStep {
  action: 'goto' | 'click' | 'fill' | 'expect_text' | 'expect_visible';
  selector?: string; text?: string; value?: string; negate?: boolean; url?: string;
}
export interface PlaywrightSpec { url: string; steps: PlaywrightStep[] }
export type AggregateOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte';
export interface DlAggregateSpec { aggregate: string; op: AggregateOp; value: number }
export type CheckSpec = HttpProbeSpec | PlaywrightSpec | DlAggregateSpec;

export interface CheckDraft { criterion_index: number; criterion: string; kind: CheckKind; spec: CheckSpec; host: string }
export interface Unchecked { index: number; criterion: string; reason: string }
export interface PartialGap { index: number; sentence: string; reason: string }
export interface Extraction { checks: CheckDraft[]; unchecked: Unchecked[]; partial: PartialGap[] }

const KNOWN_STATUS = new Set([200, 201, 202, 204, 301, 302, 303, 304, 307, 308, 400, 401, 403, 404, 405, 409, 410, 422, 429, 500, 502, 503, 504]);

/** Lower-case without diacritics, so "Không phải" and "khong phai" read the same. */
export const fold = (text: string): string => text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd');

// ---------- URLs ----------

const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
const OPENERS = '([{';

function isBalanced(text: string): boolean {
  const stack: string[] = [];
  for (const ch of text) {
    if (OPENERS.includes(ch)) stack.push(ch);
    else if (CLOSERS[ch] !== undefined && stack.pop() !== CLOSERS[ch]) return false;
  }
  return stack.length === 0;
}

/**
 * Cuts a URL out of prose: stops at a closing bracket that has no opener inside the URL (`(see https://x/a)`, markdown
 * `[t](https://x/a)`), drops trailing sentence punctuation, and keeps balanced brackets (`/wiki/A_(b)`). `url` is null
 * when an opener is left unclosed (`https://x/a(b`): the target is malformed, never guessed.
 */
export function splitUrl(raw: string): { url: string | null; rest: string } {
  const stack: string[] = [];
  let end = raw.length;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (OPENERS.includes(ch)) stack.push(ch);
    else if (CLOSERS[ch] !== undefined) {
      if (stack.pop() !== CLOSERS[ch]) { end = i; break; }
    }
  }
  let url = raw.slice(0, end);
  while (/[.,;:!?*_]$/.test(url)) url = url.slice(0, -1);
  return { url: isBalanced(url) && url !== '' ? url : null, rest: raw.slice(url.length) };
}

export type Target = { url: string; host: string } | { reason: string };

/**
 * An absolute https URL or a `/path` on one of the project's hosts. A path joins the first host without doubling `/`
 * (`//x` and `\` are refused: they would change the host); the query string is kept as written; the fragment is dropped.
 */
export function resolveTarget(raw: string, hosts: string[]): Target {
  if (hosts.length === 0) return { reason: 'no_project_url' };
  const allowed = hosts.map((h) => h.toLowerCase());
  let url: URL;
  try {
    if (raw.startsWith('/')) {
      if (raw.startsWith('//') || raw.includes('\\')) return { reason: 'malformed_url' };
      url = new URL(raw, `https://${allowed[0]}/`);
    } else {
      url = new URL(raw);
    }
  } catch {
    return { reason: 'malformed_url' };
  }
  if (url.protocol !== 'https:') return { reason: 'not_https' };
  if (url.username !== '' || url.password !== '') return { reason: 'credentials_in_url' };
  if (!allowed.includes(url.host.toLowerCase())) return { reason: 'foreign_host' };
  url.hash = '';
  return { url: url.toString(), host: url.host.toLowerCase() };
}

// ---------- masking ----------

type TokenType = 'url' | 'path' | 'text' | 'selector' | 'bad_url';
interface Token { type: TokenType; value: string }
const MARK = /\u0001(\d+)\u0002/g;
const ABS_URL = /https?:\/\/[^\s<>"'`“”‘’«»\u0001\u0002]+/gi;
const REL_PATH = /(?<![\w/.:~\\-])\/[A-Za-z0-9_][^\s"'`<>\u0001\u0002]*/g;
const QUOTED = /“([^”]{1,200})”|"([^"]{1,200})"|«([^»]{1,200})»|(?<![\w])'([^']{2,200})'(?![\w])/g;
const SELECTOR = /^(?:[#.][A-Za-z_][\w-]*|\[[\w-]+[^\]]*\])/;

function mask(sentence: string, tokens: Token[]): string {
  const put = (token: Token): string => `\u0001${tokens.push(token) - 1}\u0002`;
  let s = sentence.replace(ABS_URL, (raw) => {
    const { url, rest } = splitUrl(raw);
    return url === null ? put({ type: 'bad_url', value: raw }) : put({ type: 'url', value: url }) + rest;
  });
  s = s.replace(/`([^`\u0001\u0002]{1,200})`/g, (_m, inner: string) => {
    const value = inner.trim();
    if (value.startsWith('/') && !/\s/.test(value)) return put({ type: 'path', value });
    if (SELECTOR.test(value) && isBalanced(value)) return put({ type: 'selector', value });
    return value === '' ? ' ' : put({ type: 'text', value });
  });
  s = s.replace(QUOTED, (_m, a?: string, b?: string, c?: string, d?: string) => {
    const value = (a ?? b ?? c ?? d ?? '').trim();
    if (value.includes('\u0001')) return value; // a quoted URL: the URL token already stands
    return value === '' ? ' ' : put({ type: 'text', value });
  });
  return s.replace(REL_PATH, (raw) => {
    const { url, rest } = splitUrl(raw);
    return url === null ? put({ type: 'bad_url', value: raw }) : put({ type: 'path', value: url }) + rest;
  });
}

const tokensIn = (text: string, tokens: Token[]): Token[] =>
  [...text.matchAll(MARK)].map((m) => tokens[Number(m[1])]).filter((t): t is Token => t !== undefined);

// ---------- clause reading ----------

const NEG = /\b(?:khong phai|khong duoc|khong con|khong the|khong|chua_neg|must not|mustn't|should not|shouldn't|shall not|do not|does not|doesn't|don't|did not|didn't|never|no longer|cannot|can't|not|without|no)\b/g;
const SPLIT = /\s*(?:,\s|;\s*|→|->|=>|\bva\b|\band\b|\bnhung\b|\bbut\b|\bthen\b|\bwhile\b)\s*/;
const STATUS_A = /(?:\bstatus(?:\s*code)?|\bhttp|\bcode|\bma|\btra(?:\s*ve|\s*ra)?|\breturns?|\bresponds?(?:\s*with)?|\bphan\s*hoi|\bresponse|\bphai|\bbe|\bis(?:n't)?(?:\s+not)?)\s*(?:la\s+|is\s+|of\s+|[:=]\s*)?\b([1-5]\d\d)\b/g;
const STATUS_B = /\b([1-5]\d\d)\s+(?:ok|not found|forbidden|unauthorized|created|no content|found|bad request|internal server error|service unavailable)\b/g;
const REACH = /\b(?:truy cap duoc|mo duoc|vao duoc|reachable|accessible|loads?|available|hoat dong|works?|online|is up)\b/;
const BODY_CUE = /\b(?:chua|chua_has|contains?|includes?|hien thi|hien ra|shows?|displays?|co dong|co chu|co text|co noi dung|xuat hien|appears?|thay|see|has|co|noi dung|body|message|thong bao|tieu de|title|heading|label)\b/;
const FILL_CUE = /\b(?:nhap|dien|type|fill|enter)\b/;
const SENSITIVE = /\b(?:password|mat khau|token|secret|otp|api key|apikey)\b/;
const DL_CUE = /\b(?:dl[- ]?agent|aggregate|aggregation)\b/;
const OP = /(>=|≥|<=|≤|==|=|>|<|at least|it nhat|toi thieu|at most|toi da|greater than|lon hon|more than|less than|nho hon|equal to|equals?|bang)\s*(-?\d[\d.,]*)/;
const OPS: Record<string, AggregateOp> = {
  '>=': 'gte', '≥': 'gte', 'at least': 'gte', 'it nhat': 'gte', 'toi thieu': 'gte',
  '<=': 'lte', '≤': 'lte', 'at most': 'lte', 'toi da': 'lte',
  '>': 'gt', 'greater than': 'gt', 'lon hon': 'gt', 'more than': 'gt',
  '<': 'lt', 'less than': 'lt', 'nho hon': 'lt',
  '=': 'eq', '==': 'eq', 'equal to': 'eq', equal: 'eq', equals: 'eq', bang: 'eq',
};
const NEGATED_OP: Record<AggregateOp, AggregateOp> = { eq: 'ne', ne: 'eq', gt: 'lte', lte: 'gt', lt: 'gte', gte: 'lt' };

const negations = (clause: string): number => (clause.match(NEG) ?? []).length;

/** "1,234.5" and "1.234,5" both read as one thousand two hundred thirty-four and a half; NaN when ambiguous. */
export function parseNumber(raw: string): number {
  const s = raw.replace(/[.,;:]+$/, '');
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''));
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) return Number(s.replace(/\./g, '').replace(',', '.'));
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : Number.NaN;
}

interface Draft { status?: number; sn: boolean; body?: string; bn: boolean }
interface Sentence { specs: Array<{ kind: CheckKind; spec: CheckSpec; host: string }>; reason: string; targets: string[]; skipped: string[] }

const newDraft = (): Draft => ({ sn: false, bn: false });

function addTo(map: Map<string, Draft[]>, url: string, field: 'status' | 'body', value: number | string, negated: boolean): void {
  const list = map.get(url) ?? [];
  let last = list[list.length - 1];
  if (!last || (field === 'status' ? last.status !== undefined : last.body !== undefined)) { last = newDraft(); list.push(last); }
  if (field === 'status') { last.status = value as number; last.sn = negated; } else { last.body = value as string; last.bn = negated; }
  map.set(url, list);
}

/** Reads one sentence. `carry`: the single target of the earlier sentences of the same criterion, when it had exactly one. */
function readSentence(sentence: string, hosts: string[], carry: string[]): Sentence {
  const tokens: Token[] = [];
  const masked = mask(sentence, tokens);
  const out: Sentence = { specs: [], reason: '', targets: [], skipped: [] };
  let badReason = '';
  const targetOf = new Map<number, { url: string; host: string }>();
  tokens.forEach((token, i) => {
    if (token.type === 'bad_url') { badReason ||= 'malformed_url'; out.skipped.push('malformed_url'); return; }
    if (token.type !== 'url' && token.type !== 'path') return;
    const target = resolveTarget(token.value, hosts);
    if ('reason' in target) { badReason ||= target.reason; out.skipped.push(target.reason); } else targetOf.set(i, target);
  });
  const valid = [...targetOf.values()];
  out.targets = [...new Set(valid.map((t) => t.url))];
  // "chưa" (not yet) and "chứa" (contains) fold to the same text: tell them apart before folding.
  const folded = fold(masked.normalize('NFC').replace(/chưa/gi, 'chua_neg').replace(/chứa/gi, 'chua_has'));
  const hasMark = (t: Token) => tokens.indexOf(t);
  const clauses = folded.split(SPLIT).filter((c) => c.trim() !== '');

  if (/\b(?:POST|PUT|PATCH|DELETE)\b/.test(masked)) return { ...out, reason: 'mutating_method' };
  if (DL_CUE.test(folded)) return { ...out, ...readAggregate(clauses, tokens) };
  const hostFor = (url: string): string => valid.find((t) => t.url === url)?.host ?? '';
  // An earlier sentence's target is inherited only by a sentence that names no target of its own (a refused one included).
  const anyTarget = tokens.some((t) => t.type === 'url' || t.type === 'path' || t.type === 'bad_url');
  const sentenceTargets = (): string[] => (out.targets.length > 0 ? out.targets : anyTarget ? [] : carry);

  // UI interaction (click / fill) on a page: a Playwright check stored for regression.
  const ui = clauses.some((c) => (FILL_CUE.test(c) || clickCue(c, masked)) && tokensIn(c, tokens).some((t) => t.type === 'text' || t.type === 'selector'));
  if (ui && sentenceTargets().length > 0) {
    if (FILL_CUE.test(folded) && (SENSITIVE.test(folded) || tokens.some((t) => SENSITIVE.test(fold(t.value))))) return { ...out, reason: 'sensitive_input' };
    const url = sentenceTargets()[0] as string;
    const steps: PlaywrightStep[] = [{ action: 'goto', url }];
    for (const clause of clauses) {
      const toks = tokensIn(clause, tokens);
      const sel = toks.find((t) => t.type === 'selector');
      const txt = toks.find((t) => t.type === 'text');
      const negate = negations(clause) > 0;
      if (negations(clause) > 1) return { ...out, reason: 'ambiguous_negation' };
      if (FILL_CUE.test(clause) && sel && txt) steps.push({ action: 'fill', selector: sel.value, value: txt.value });
      else if (clickCue(clause, masked) && (sel || txt)) steps.push({ action: 'click', ...(sel ? { selector: sel.value } : { text: (txt as Token).value }) });
      else if (BODY_CUE.test(clause) && sel) steps.push({ action: 'expect_visible', selector: sel.value, negate });
      else if (BODY_CUE.test(clause) && txt) steps.push({ action: 'expect_text', text: txt.value, negate });
    }
    if (steps.length > 1) {
      const spec: PlaywrightSpec = { url, steps };
      return { ...out, specs: [{ kind: 'playwright', spec, host: hostFor(url) || (resolveHost(url)) }] };
    }
    return { ...out, reason: 'unsupported_ui_step' };
  }

  const drafts = new Map<string, Draft[]>();
  let current: string[] = [];
  for (const clause of clauses) {
    const own = tokensIn(clause, tokens).filter((t) => t.type === 'url' || t.type === 'path')
      .map((t) => targetOf.get(hasMark(t))?.url).filter((u): u is string => u !== undefined);
    if (own.length > 0) current = [...new Set(own)];
    const bound = current.length > 0 ? current : sentenceTargets();
    const neg = negations(clause);
    if (neg > 1) return { ...out, reason: 'ambiguous_negation' };
    const negated = neg === 1;
    const codes = new Set<number>();
    for (const m of [...clause.matchAll(STATUS_A), ...clause.matchAll(STATUS_B)]) {
      const code = Number(m[1]);
      if (KNOWN_STATUS.has(code)) codes.add(code);
    }
    const bare = new Set([...clause.matchAll(/\b([1-5]\d\d)\b/g)].map((m) => Number(m[1])).filter((c) => KNOWN_STATUS.has(c)));
    if (codes.size > 1 || bare.size > codes.size) return { ...out, reason: 'ambiguous_status' }; // "200 hoặc 301": one status per check
    const bodies = tokensIn(clause, tokens).filter((t) => t.type === 'text');
    const wantsBody = bodies.length > 0 && BODY_CUE.test(clause);
    const status = codes.size === 1 ? [...codes][0] as number : REACH.test(clause) ? 200 : undefined;
    for (const url of bound) {
      if (status !== undefined) addTo(drafts, url, 'status', status, negated);
      if (wantsBody) for (const b of bodies) if (b.value.length >= 2) addTo(drafts, url, 'body', b.value.slice(0, MAX_TEXT), negated);
    }
  }
  const seen = new Set<string>();
  for (const [url, list] of drafts) {
    for (const d of list) {
      if (d.status === undefined && d.body === undefined) continue;
      const spec: HttpProbeSpec = {
        method: 'GET', url, expect_status: d.status ?? 200, negate_status: d.status === undefined ? false : d.sn,
        expect_body_contains: d.body ?? '', negate_body: d.bn,
      };
      const key = JSON.stringify(spec);
      if (seen.has(key)) continue;
      seen.add(key);
      out.specs.push({ kind: 'http_probe', spec, host: hostFor(url) || resolveHost(url) });
    }
  }
  if (out.specs.length > 0) return out;
  if (badReason && sentenceTargets().length === 0) return { ...out, reason: badReason };
  if (sentenceTargets().length === 0) return { ...out, reason: badReason || (clauses.some((c) => /\b[1-5]\d\d\b/.test(c)) ? 'no_target' : 'no_check_found') };
  return { ...out, reason: 'no_expectation' };
}

function resolveHost(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

function clickCue(clause: string, maskedOriginal: string): boolean {
  return /\b(?:click|bam|press|tap|select|chon)\b/.test(clause) || (/nhấn/i.test(maskedOriginal) && /\bnhan\b/.test(clause)) || /\bnhan (?:nut|vao)\b/.test(clause);
}

/** `dl_agent_aggregate`: a quoted aggregate name and an explicit operator with a number. */
function readAggregate(clauses: string[], tokens: Token[]): Pick<Sentence, 'specs' | 'reason'> {
  const name = tokens.find((t) => t.type === 'text' && /^[A-Za-z_][\w.:-]{1,80}$/.test(t.value) || t.type === 'selector' && /^[A-Za-z_][\w.:-]{1,80}$/.test(t.value));
  if (!name) return { specs: [], reason: 'no_aggregate_name' };
  for (const clause of clauses) {
    const m = OP.exec(clause);
    if (!m) continue;
    if (negations(clause) > 1) return { specs: [], reason: 'ambiguous_negation' };
    const value = parseNumber(m[2] as string);
    if (!Number.isFinite(value)) return { specs: [], reason: 'ambiguous_number' };
    const op = OPS[m[1] as string] as AggregateOp;
    return { specs: [{ kind: 'dl_agent_aggregate', spec: { aggregate: name.value, op: negations(clause) === 1 ? NEGATED_OP[op] : op, value }, host: '' }], reason: '' };
  }
  return { specs: [], reason: 'no_operator' };
}

// ---------- criteria -> checks ----------

/** Sentence boundaries sit after . ! ? ; followed by space, so dots inside URLs and numbers never split. */
export const sentencesOf = (criterion: string): string[] => criterion.split(/(?<=[.!?;。])\s+/).map((s) => s.trim()).filter(Boolean);

/** `hosts`: the project's own hosts (first one resolves relative paths). Without any host nothing can be probed. */
export function extractChecks(acceptanceCriteria: string, hosts: string[]): Extraction {
  const out: Extraction = { checks: [], unchecked: [], partial: [] };
  const keys = new Set<string>();
  criteriaOf(acceptanceCriteria).forEach((criterion, index) => {
    let carry: string[] = [];
    let produced = 0;
    const gaps: PartialGap[] = [];
    for (const sentence of sentencesOf(criterion)) {
      const read = readSentence(sentence, hosts, carry);
      if (read.targets.length > 0) carry = read.targets.length === 1 ? read.targets : [];
      if (read.specs.length === 0) { gaps.push({ index, sentence, reason: read.reason || 'no_check_found' }); continue; }
      if (read.skipped[0]) gaps.push({ index, sentence, reason: read.skipped[0] }); // a refused target next to a good one
      for (const s of read.specs) {
        const key = `${s.kind}\n${JSON.stringify(s.spec)}`;
        if (keys.has(key)) continue;
        if (out.checks.length >= MAX_CHECKS) { gaps.push({ index, sentence, reason: 'too_many_checks' }); continue; }
        keys.add(key);
        out.checks.push({ criterion_index: index, criterion, kind: s.kind, spec: s.spec, host: s.host });
        produced++;
      }
    }
    // The most telling reason wins: a refused URL says more than "no expectation" on a sentence beside it.
    const vague = new Set(['no_check_found', 'no_expectation', 'no_target']);
    if (produced === 0) out.unchecked.push({ index, criterion, reason: (gaps.find((g) => !vague.has(g.reason)) ?? gaps[0])?.reason ?? 'no_check_found' });
    else out.partial.push(...gaps);
  });
  return out;
}

// ---------- evaluation and mutation ----------

export interface HttpResponse { status: number; body: string }

/** The http_probe verdict on one response. Both expectations must hold; each one may be negated. */
export function evaluateHttp(spec: HttpProbeSpec, res: HttpResponse): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (spec.expect_status !== null && (res.status === spec.expect_status) === spec.negate_status) {
    reasons.push(spec.negate_status ? `status was ${res.status}, expected anything but ${spec.expect_status}` : `status was ${res.status}, expected ${spec.expect_status}`);
  }
  if (spec.expect_body_contains !== '' && res.body.includes(spec.expect_body_contains) === spec.negate_body) {
    reasons.push(spec.negate_body ? `body contains "${spec.expect_body_contains}" but must not` : `body lacks "${spec.expect_body_contains}"`);
  }
  return { pass: reasons.length === 0, reasons };
}

/** What a dead service answers: a good check must fail against it. */
export const DEGRADED_RESPONSE: HttpResponse = { status: 503, body: '' };

export interface MutationResult { total: number; caught: number; survivors: string[] }

/**
 * Mutation quality of one http_probe on the response it passed: each mutant must FAIL. Mutants: the inverted status
 * expectation, the inverted body expectation (same response), and the original check against a degraded response (a check
 * that still passes on a 503 with an empty body cannot tell a working page from a broken one).
 */
export function mutationOf(spec: HttpProbeSpec, res: HttpResponse): MutationResult {
  const mutants: Array<[string, boolean]> = [];
  if (spec.expect_status !== null) mutants.push(['flip_status', !evaluateHttp({ ...spec, negate_status: !spec.negate_status }, res).pass]);
  if (spec.expect_body_contains !== '') mutants.push(['flip_body', !evaluateHttp({ ...spec, negate_body: !spec.negate_body }, res).pass]);
  mutants.push(['degraded_response', !evaluateHttp(spec, DEGRADED_RESPONSE).pass]);
  return { total: mutants.length, caught: mutants.filter(([, killed]) => killed).length, survivors: mutants.filter(([, killed]) => !killed).map(([name]) => name) };
}

// ---------- validation of stored specs ----------

/** A stored http_probe is re-validated before every run: GET/HEAD only, https on a project host, a real expectation. */
export function validateHttpSpec(spec: unknown, hosts: string[]): HttpProbeSpec | string {
  const s = spec as Partial<HttpProbeSpec> | null;
  if (!s || typeof s !== 'object') return 'spec is not an object';
  if (s.method !== 'GET' && s.method !== 'HEAD') return 'only GET and HEAD are probed';
  if (typeof s.url !== 'string' || s.url.startsWith('/')) return 'url must be absolute';
  const target = resolveTarget(s.url, hosts);
  if ('reason' in target) return `url refused: ${target.reason}`;
  const status = s.expect_status ?? null;
  if (status !== null && (!Number.isInteger(status) || status < 100 || status > 599)) return 'expect_status must be 100-599';
  const body = typeof s.expect_body_contains === 'string' ? s.expect_body_contains : '';
  if (body.length > MAX_TEXT || (body !== '' && body.length < 2)) return 'expect_body_contains must be 2-200 characters';
  if (status === null && body === '') return 'spec has no expectation';
  if (s.method === 'HEAD' && body !== '') return 'HEAD cannot check a body';
  return { method: s.method, url: target.url, expect_status: status, negate_status: s.negate_status === true, expect_body_contains: body, negate_body: s.negate_body === true };
}

// ---------- Playwright script ----------

/** A Playwright test as text, for regression runs outside the Worker. Every value goes through JSON.stringify. */
export function playwrightScript(spec: PlaywrightSpec, title: string): string {
  const q = (v: string | undefined): string => JSON.stringify(v ?? '');
  const locator = (s: PlaywrightStep): string => (s.selector ? `page.locator(${q(s.selector)})` : `page.getByText(${q(s.text)})`);
  const lines = spec.steps.map((s) => {
    switch (s.action) {
      case 'goto': return `  await page.goto(${q(s.url ?? spec.url)});`;
      case 'click': return `  await ${locator(s)}.first().click();`;
      case 'fill': return `  await page.locator(${q(s.selector)}).fill(${q(s.value)});`;
      case 'expect_visible': return `  await expect(${locator(s)}.first())${s.negate ? '.not' : ''}.toBeVisible();`;
      default: return `  await expect(page.getByText(${q(s.text)}).first())${s.negate ? '.not' : ''}.toBeVisible();`;
    }
  });
  return [`import { test, expect } from '@playwright/test';`, '', `test(${q(title.slice(0, 200))}, async ({ page }) => {`, ...lines, '});', ''].join('\n');
}

/** One line for lists and error messages. */
export function describeSpec(kind: CheckKind, spec: CheckSpec): string {
  if (kind === 'http_probe') {
    const s = spec as HttpProbeSpec;
    const parts = [`${s.method} ${s.url}`];
    if (s.expect_status !== null) parts.push(`status ${s.negate_status ? '!= ' : ''}${s.expect_status}`);
    if (s.expect_body_contains !== '') parts.push(`body ${s.negate_body ? 'not ' : ''}contains "${s.expect_body_contains}"`);
    return parts.join(', ');
  }
  if (kind === 'playwright') return `UI on ${(spec as PlaywrightSpec).url}: ${(spec as PlaywrightSpec).steps.length} steps`;
  const a = spec as DlAggregateSpec;
  return `aggregate ${a.aggregate} ${a.op} ${a.value}`;
}
