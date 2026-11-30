import { AppError, forbidden, invalid, nowIso, type Env } from '../env';
import { redactText, scrubUrl } from '../observability/scrub';
import { elementItems, readEvidence, type ElementBox, type ElementDetail, type EvidenceItem } from '../shared';
import type { Ctx } from './context';
import { redact } from './evidence';
import { MAX_FILES_PER_REQUEST } from './files';
import { loadRow } from './requests';

/**
 * Orca F2 (RT-1536): pick-an-element evidence. The viewer clicks an element on a page of the project's running product
 * (web/public/pick-element.js); its CSS selector, outerHTML, a computed-style subset, its box and a cropped PNG attach to
 * the request as an evidence item of kind 'element'. Agents read it through get_request.
 *
 * PII is the risk floor (PDPL 2025, ND 356/2025): the page redacts before it sends, and the server redacts again here,
 * whatever the page did, before anything is stored: e-mails, phone numbers, secret/token shapes, person names in text
 * and human-facing attributes, typed values (input/textarea/option), scripts, comments, and every text inside an
 * element marked as personal data. The PNG is drawn by the page from its already redacted copy; the server cannot
 * read pixels, so it only checks that it is a PNG within 300 KB.
 *
 * Off unless the runtime setting orca_f2_enabled says so, and it expires: "on" (or "1", "true") lasts 30 days from the
 * moment it was set; an ISO time with zone ("2026-12-31T23:59:59+07:00") lasts until then. Pages are accepted only from
 * the origins in the setting ui_hosts:<project id> (space or comma separated).
 */

export interface ElementCapture { selector: string; html: string; style: Record<string, string>; box: ElementBox; pngBase64: string }
export interface CleanCapture { selector: string; html: string; style: Record<string, string>; box: ElementBox; png: Uint8Array | null }

export const ORCA_F2_KEY = 'orca_f2_enabled';
export const ORCA_F2_DEFAULT_DAYS = 30;
export const UI_HOSTS_PREFIX = 'ui_hosts:';
export const ELEMENT_HTML_MAX_BYTES = 8 * 1024;
/** Larger HTML is refused rather than cut before redaction: a cut could split an e-mail so the rest no longer matches. */
export const ELEMENT_HTML_INPUT_MAX_BYTES = 64 * 1024;
export const ELEMENT_PNG_MAX_BYTES = 300 * 1024;
export const MAX_ELEMENTS_PER_REQUEST = 10;
/** A whole capture body: the PNG as base64 plus the HTML and the rest. */
export const ELEMENT_BODY_MAX_BYTES = Math.ceil(ELEMENT_PNG_MAX_BYTES * 4 / 3) + ELEMENT_HTML_INPUT_MAX_BYTES + 32 * 1024;
const SELECTOR_MAX = 500;
const STYLE_MAX_ENTRIES = 60;
const STYLE_VALUE_MAX = 300;
const STYLE_KEY = /^-{0,2}[a-z][a-z0-9-]{0,60}$/;
const BOX_LIMIT = 1_000_000;
const DAY_MS = 86_400_000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MASK = '[redacted]';

// --- the setting ---------------------------------------------------------------------------------------------------

/** Whether F2 is on at `now` for a setting value and the time it was written; anything unreadable is off. */
export function f2Active(value: string, updatedAt: string, now: number): boolean {
  const v = value.trim();
  if (['on', '1', 'true'].includes(v.toLowerCase())) {
    const since = Date.parse(updatedAt);
    return Number.isFinite(since) && now < since + ORCA_F2_DEFAULT_DAYS * DAY_MS;
  }
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
    const until = Date.parse(v);
    return Number.isFinite(until) && now < until;
  }
  return false;
}

export async function isF2On(env: Env, now = Date.now()): Promise<boolean> {
  const row = await env.DB.prepare('SELECT value, updated_at FROM settings WHERE key = ?').bind(ORCA_F2_KEY)
    .first<{ value: string; updated_at: string }>();
  return row ? f2Active(String(row.value ?? ''), String(row.updated_at ?? ''), now) : false;
}

/** The URL in a string, or null when it is not one (an answer, not a failure: callers reject or skip it). */
function urlOf(value: string): URL | null {
  try {
    return new URL(value);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** The origins a project registered for element picking; an entry that is not an http(s) origin is skipped and logged. */
export async function uiHostsOf(env: Env, projectId: string): Promise<string[]> {
  const value = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(UI_HOSTS_PREFIX + projectId).first<string>('value');
  const out: string[] = [];
  for (const entry of String(value ?? '').split(/[\s,]+/).filter(Boolean)) {
    const url = urlOf(entry);
    if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost'))) {
      console.warn(JSON.stringify({ event: 'ui_hosts_entry_skipped', project: projectId, entry: entry.slice(0, 100) }));
      continue;
    }
    if (!out.includes(url.origin)) out.push(url.origin);
  }
  return out;
}

const featureOff = (): AppError => new AppError(403, 'FEATURE_OFF', 'Chọn phần tử làm bằng chứng đang tắt (orca_f2_enabled).');

/** For the receiving page: the origins it may take a capture from, for a request the viewer can see. */
export async function elementHosts(ctx: Ctx, requestId: number): Promise<string[]> {
  if (!(await isF2On(ctx.env))) throw featureOff();
  const row = await loadRow(ctx, requestId);
  return uiHostsOf(ctx.env, String(row.project_id));
}

// --- redaction -----------------------------------------------------------------------------------------------------

/** Two to five capitalised words (Vietnamese letters included), or two to five words in capitals: a person's name. */
const NAME = /(?<!\p{L})\p{Lu}[\p{Ll}\p{M}]+(?:[ \u00a0]+\p{Lu}[\p{Ll}\p{M}]+){1,4}(?!\p{L})/gu;
const CAPS_NAME = /(?<!\p{L})\p{Lu}[\p{Lu}\p{M}]+(?:[ \u00a0]+\p{Lu}[\p{Lu}\p{M}]+){1,4}(?!\p{L})/gu;
/** Attribute names or values that say an element holds personal data. */
const PII_MARK = /name|e-?mail|phone|\btel\b|mobile|guest|passport|address|birth|\bdob\b|cccd|cmnd|identity|national-?id|customer|khach/i;
/** Attributes whose value says what an element holds (checked against PII_MARK). */
const MARK_ATTRS = new Set(['class', 'id', 'name', 'autocomplete', 'itemprop', 'data-field', 'data-testid', 'aria-label']);
/** What people typed or picked: dropped. */
const TYPED_ATTRS = new Set(['value', 'data-value', 'data-original-title', 'srcdoc']);
/** Structure, not prose: secrets, e-mails, phones and URL queries go, the rest stays readable for the agent. */
const STRUCTURAL_ATTRS = new Set([
  'class', 'id', 'style', 'href', 'src', 'srcset', 'type', 'role', 'for', 'rel', 'lang', 'dir', 'width', 'height', 'tabindex',
  'name', 'action', 'method', 'target', 'colspan', 'rowspan', 'viewbox', 'd', 'fill', 'stroke', 'transform', 'xmlns',
  'autocomplete', 'itemprop', 'data-testid', 'disabled', 'hidden', 'checked', 'selected', 'loading', 'decoding',
]);
const ATTR = /(\s+)([^\s=\/>]+)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+))?/g;
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const ENTITY = /&#(x[0-9a-f]+|\d+);/gi;

/** Numeric entities of plain characters decoded, so "an&#64;example.com" cannot slip past the e-mail pattern. */
const decodeEntities = (text: string): string => text.replace(ENTITY, (match, code: string) => {
  const point = code[0] === 'x' || code[0] === 'X' ? parseInt(code.slice(1), 16) : parseInt(code, 10);
  const char = Number.isFinite(point) && point < 0x110000 ? String.fromCodePoint(point) : '';
  return /^[\w@.+\-]$/.test(char) ? char : match;
});

const redactNames = (text: string): string => text.replace(NAME, '[name]').replace(CAPS_NAME, '[name]');

/** Free text from a page: secrets, e-mails and phone numbers (scrub.ts, evidence.ts), then names. */
export function redactPageText(text: string): string {
  return redactNames(redactText(redact(decodeEntities(text))));
}

const unquote = (value: string): { quote: string; body: string } =>
  (value[0] === '"' || value[0] === "'" ? { quote: value[0], body: value.slice(1, -1) } : { quote: '"', body: value });

/** Whether a start tag says its element holds personal data. */
function isPiiTag(tag: string): boolean {
  if (/\sdata-(?:pii|private|sensitive)\b/i.test(tag)) return true;
  return [...tag.matchAll(ATTR)].some(([, , name, , value]) => {
    const key = name!.toLowerCase();
    return MARK_ATTRS.has(key) && value !== undefined && PII_MARK.test(unquote(value).body);
  });
}

/** A start tag with typed values dropped and every attribute value redacted by what it is. */
function redactTag(tag: string, inPii: boolean): string {
  const head = /^<\s*[a-z][\w-]*/i.exec(tag);
  if (!head) return redactPageText(tag);
  const close = /\s*\/?>$/.exec(tag)?.[0] ?? '';
  const body = tag.slice(head[0].length, tag.length - close.length);
  const attrs = body.replace(ATTR, (match, space: string, name: string, eq: string | undefined, value: string | undefined) => {
    const key = name.toLowerCase();
    if (TYPED_ATTRS.has(key)) return '';
    if (value === undefined) return match;
    const { quote, body: raw } = unquote(value);
    const plain = decodeEntities(raw);
    let next: string;
    if (STRUCTURAL_ATTRS.has(key)) next = redactText(redact(plain));
    else if (inPii || PII_MARK.test(key)) next = MASK;
    else next = redactPageText(plain);
    return `${space}${name}${eq}${quote}${next.replaceAll(quote, quote === '"' ? '&quot;' : '&#39;')}${quote}`;
  });
  return `${head[0]}${attrs}${close}`;
}

/** Cuts to `max` UTF-8 bytes on a character boundary, ending with "…" when it cut. */
function truncateBytes(text: string, max: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= max) return text;
  let bytes = 3; // the ellipsis
  let out = '';
  for (const char of text) {
    const size = encoder.encode(char).length;
    if (bytes + size > max) break;
    bytes += size;
    out += char;
  }
  return `${out}…`;
}

/** The outerHTML of a picked element with personal data and secrets removed, at most 8 KB. */
export function redactElementHtml(html: string): string {
  const cleared = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|noscript|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/(<textarea\b[^>]*>)[\s\S]*?(<\/textarea\s*>|$)/gi, '$1$2')
    .replace(/(<option\b[^>]*>)[\s\S]*?(?=<\/option\s*>|<option\b|<\/select\s*>|$)/gi, '$1');
  const stack: { name: string; pii: boolean }[] = [];
  const inPii = (): boolean => stack.some((open) => open.pii);
  const parts = cleared.split(/(<[^>]*>)/);
  const out = parts.map((part) => {
    if (!part.startsWith('<')) return inPii() && part.trim() ? MASK : redactPageText(part);
    const end = /^<\/\s*([a-z][\w-]*)/i.exec(part);
    if (end) {
      const name = end[1]!.toLowerCase();
      const at = stack.map((open) => open.name).lastIndexOf(name);
      if (at !== -1) stack.length = at;
      return part;
    }
    const start = /^<\s*([a-z][\w-]*)/i.exec(part);
    const pii = start !== null && isPiiTag(part);
    const safe = redactTag(part, inPii() || pii);
    if (start && !VOID.has(start[1]!.toLowerCase()) && !/\/\s*>$/.test(part)) stack.push({ name: start[1]!.toLowerCase(), pii });
    return safe;
  });
  return truncateBytes(out.join(''), ELEMENT_HTML_MAX_BYTES);
}

// --- validation ----------------------------------------------------------------------------------------------------

function decodePng(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const base64 = value.trim().replace(/^data:image\/png;base64,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 === 1) throw invalid('Ảnh PNG không đọc được (base64).');
  if (Math.floor(base64.length * 3 / 4) - (base64.match(/=+$/)?.[0].length ?? 0) > ELEMENT_PNG_MAX_BYTES) {
    throw invalid('Ảnh vượt quá 300 KB.');
  }
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (bytes.length > ELEMENT_PNG_MAX_BYTES) throw invalid('Ảnh vượt quá 300 KB.');
  if (bytes.length < PNG_SIGNATURE.length || PNG_SIGNATURE.some((byte, i) => bytes[i] !== byte)) throw invalid('Ảnh phải là PNG.');
  return bytes;
}

function cleanBox(value: unknown): ElementBox {
  const box = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const read = (key: string): number => {
    const n = box[key];
    if (typeof n !== 'number' || !Number.isFinite(n)) throw invalid('box (x, y, w, h) phải là số.');
    return Math.round(Math.max(-BOX_LIMIT, Math.min(BOX_LIMIT, n)) * 10) / 10;
  };
  return { x: read('x'), y: read('y'), w: read('w'), h: read('h') };
}

function cleanStyle(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(out).length >= STYLE_MAX_ENTRIES) break;
    if (!STYLE_KEY.test(key) || typeof raw !== 'string') continue;
    // A CSS value is not prose: secrets, e-mails, phones and URL queries go, font and colour names stay.
    out[key] = redactText(redact(decodeEntities(raw.slice(0, STYLE_VALUE_MAX))));
  }
  return out;
}

/** A capture from the page, validated and redacted; throws a clear 400 for what is not a capture. */
export function sanitizeCapture(raw: unknown): CleanCapture {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const selector = typeof value.selector === 'string' ? value.selector.trim() : '';
  if (!selector) throw invalid('Thiếu selector của phần tử.');
  const html = typeof value.html === 'string' ? value.html : '';
  if (new TextEncoder().encode(html).length > ELEMENT_HTML_INPUT_MAX_BYTES) throw invalid('HTML của phần tử vượt quá 64 KB.');
  return {
    selector: redactPageText(selector.slice(0, SELECTOR_MAX)),
    html: redactElementHtml(html),
    style: cleanStyle(value.style),
    box: cleanBox(value.box),
    png: decodePng(value.pngBase64),
  };
}

// --- storage -------------------------------------------------------------------------------------------------------

/** evidence_items as a JSON array for SQL; NULL (so json_* reads nothing and the guard fails) when it is not one. */
const ITEMS_ARRAY = `CASE WHEN evidence_items = '' THEN '[]' WHEN json_valid(evidence_items) AND json_type(evidence_items) = 'array' THEN evidence_items END`;
/** Room for one more element on this request, evaluated the same way by each statement of the batch. */
const ROOM = `EXISTS (SELECT 1 FROM requests WHERE id = ? AND ${ITEMS_ARRAY} IS NOT NULL
  AND (SELECT COUNT(*) FROM json_each(${ITEMS_ARRAY}) WHERE json_extract(value, '$.kind') = 'element') < ?)`;

export interface ElementDeps { ctx: Ctx; origin: string }

/**
 * Stores a picked element as an evidence item of kind 'element' (after the boxes per criterion), with its PNG as an
 * attachment of the request. Owner, partner and staff may; a read-only viewer may not.
 */
export async function storeElementEvidence(requestId: number, capture: ElementCapture, deps: ElementDeps): Promise<EvidenceItem> {
  const { ctx } = deps;
  if (!(await isF2On(ctx.env))) throw featureOff();
  if (ctx.actor.kind === 'viewer') throw forbidden();
  const row = await loadRow(ctx, requestId);
  const hosts = await uiHostsOf(ctx.env, String(row.project_id));
  const origin = urlOf(deps.origin)?.origin ?? '';
  if (!origin || !hosts.includes(origin)) throw forbidden('Trang này không nằm trong ui_hosts của dự án.');
  const clean = sanitizeCapture(capture);
  if (elementItems(readEvidence(row.evidence_items)).length >= MAX_ELEMENTS_PER_REQUEST) {
    throw invalid(`Mỗi yêu cầu tối đa ${MAX_ELEMENTS_PER_REQUEST} phần tử đã chọn.`);
  }
  const db = ctx.env.DB;
  const at = nowIso();
  const fileId = clean.png ? crypto.randomUUID() : null;
  const key = fileId ? `requests/${requestId}/${fileId}.png` : null;
  if (clean.png) {
    const files = await db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE request_id = ?').bind(requestId).first<{ n: number }>();
    if ((files?.n ?? 0) >= MAX_FILES_PER_REQUEST) throw invalid(`Mỗi yêu cầu tối đa ${MAX_FILES_PER_REQUEST} tệp.`);
  }
  const element: ElementDetail = {
    selector: clean.selector, html: clean.html, style: clean.style, box: clean.box, origin, by: ctx.actor.name, at,
  };
  const item: EvidenceItem = {
    kind: 'element', element,
    criterion: `Phần tử: ${clean.selector}`.slice(0, 500), na: false,
    text: `Đã chọn trên ${scrubUrl(origin)} (${Math.round(clean.box.w)}×${Math.round(clean.box.h)} px) bởi ${ctx.actor.name}.`,
    links: [], attachment_ids: fileId ? [fileId] : [],
  };
  if (key && clean.png) await ctx.env.FILES.put(key, clean.png.slice().buffer, { httpMetadata: { contentType: 'image/png' } });
  const cap = MAX_ELEMENTS_PER_REQUEST;
  const stmts: D1PreparedStatement[] = [];
  if (fileId && clean.png) {
    stmts.push(db.prepare(
      `INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
       SELECT ?, ?, NULL, 0, ?, 'image/png', ?, ?, ?, ? WHERE ${ROOM}`,
    ).bind(fileId, requestId, `element-${at.replace(/\D/g, '').slice(0, 14)}.png`, clean.png.length, key, ctx.actor.id, at, requestId, cap));
  }
  stmts.push(db.prepare(
    `INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) SELECT ?, ?, ?, 'element_evidence', ?, ? WHERE ${ROOM}`,
  ).bind(requestId, ctx.actor.name, ctx.actor.kind, clean.selector.slice(0, 200), at, requestId, cap));
  stmts.push(db.prepare(
    `UPDATE requests SET evidence_items = json_insert(${ITEMS_ARRAY}, '$[#]', json(?)) WHERE id = ? AND ${ROOM}`,
  ).bind(JSON.stringify(item), requestId, requestId, cap));
  try {
    const results = await db.batch(stmts);
    if ((results[results.length - 1]?.meta.changes ?? 0) === 0) {
      throw invalid(`Mỗi yêu cầu tối đa ${MAX_ELEMENTS_PER_REQUEST} phần tử đã chọn.`);
    }
  } catch (error) {
    // Nothing was written in the batch (the guard failed or it rolled back): the picture would be an orphan.
    if (key) await ctx.env.FILES.delete(key);
    throw error;
  }
  return item;
}
