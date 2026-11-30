/**
 * Evidence per acceptance criterion (RT-0396): a delivery carries one evidence box for each criterion of the request,
 * holding what was checked and seen (text), links and attached files, or "not applicable" with a reason. Shared by the
 * Worker (validation on deliver) and the web form (the review step before sending), so both report the same gaps.
 */

/** Orca F2 (RT-1536): where a picked element sat on the page, in CSS pixels. */
export interface ElementBox { x: number; y: number; w: number; h: number }

/** A picked element as stored: every text was redacted on the server before it was written (services/elementEvidence). */
export interface ElementDetail {
  selector: string;
  html: string;
  style: Record<string, string>;
  box: ElementBox;
  /** The page's origin, one of the project's ui_hosts. */
  origin: string;
  by: string;
  at: string;
}

export interface EvidenceItem {
  /** Absent for a box per acceptance criterion; 'element' for a picked element (Orca F2), kept after the boxes. */
  kind?: 'element';
  element?: ElementDetail;
  criterion: string;
  /** Not applicable: `text` is then the reason. */
  na: boolean;
  /** Where it was checked and what was seen there (or, with `na`, why the criterion does not apply). */
  text: string;
  links: string[];
  attachment_ids: string[];
}

export const MAX_CRITERIA = 30;
export const EVIDENCE_TEXT_MAX = 2000;
const MAX_LINKS = 5;
const MAX_FILES = 6;
/** A reason for "not applicable" is at least this long; so is a written evidence without a file or a link. */
export const NA_REASON_MIN = 10;
export const EVIDENCE_TEXT_MIN = 20;

/** The acceptance criteria of a request, one per line, without list markers. */
export function criteriaOf(text: string): string[] {
  return text.split('\n').map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim()).filter(Boolean).slice(0, MAX_CRITERIA);
}

export function isEvidenceLink(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Links typed into one box, separated by spaces or new lines. */
export function linksOf(text: string): string[] {
  return text.split(/\s+/).map((part) => part.trim()).filter(Boolean);
}

export const emptyEvidence = (criterion: string): EvidenceItem => ({ criterion, na: false, text: '', links: [], attachment_ids: [] });

/** What is missing in one box, in words for the person filling it; '' when the box is complete. */
export function evidenceProblem(item: EvidenceItem | undefined): string {
  if (!item) return 'Cần bằng chứng hoặc chọn "Không áp dụng".';
  const text = item.text.trim();
  if (text.length > EVIDENCE_TEXT_MAX) return `Tối đa ${EVIDENCE_TEXT_MAX} ký tự.`;
  if (item.links.some((link) => !isEvidenceLink(link))) return 'Liên kết phải bắt đầu bằng https:// hoặc http://.';
  if (item.links.length > MAX_LINKS) return `Tối đa ${MAX_LINKS} liên kết.`;
  if (item.attachment_ids.length > MAX_FILES) return `Tối đa ${MAX_FILES} tệp cho một tiêu chí.`;
  if (item.na) return text.length >= NA_REASON_MIN ? '' : `Ghi lý do không áp dụng (ít nhất ${NA_REASON_MIN} ký tự).`;
  if (item.attachment_ids.length > 0 || item.links.length > 0) return '';
  if (text.length >= EVIDENCE_TEXT_MIN) return '';
  return text.length === 0
    ? 'Cần bằng chứng: ảnh, nhật ký, liên kết, hoặc ghi nơi kiểm tra và điều đã thấy.'
    : `Cần bằng chứng cụ thể hơn: nơi kiểm tra và điều đã thấy (ít nhất ${EVIDENCE_TEXT_MIN} ký tự), hoặc gắn ảnh, liên kết.`;
}

/** Every box that is not complete, by criterion index. */
export function evidenceProblems(criteria: string[], items: (EvidenceItem | undefined)[]): Map<number, string> {
  const problems = new Map<number, string>();
  criteria.forEach((_, index) => {
    const problem = evidenceProblem(items[index]);
    if (problem) problems.set(index, problem);
  });
  return problems;
}

/** Reads stored evidence (requests.evidence_items); anything unreadable reads as none. */
export function readEvidence(value: unknown): EvidenceItem[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.flatMap((raw) => { const item = storedItem(raw); return item ? [item] : []; }) : [];
  } catch {
    return [];
  }
}

const strings = (value: unknown, max: number): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean).slice(0, max + 1) : [];

export type ElementItem = EvidenceItem & { kind: 'element'; element: ElementDetail };
export const isElementItem = (item: EvidenceItem): item is ElementItem => item.kind === 'element' && item.element !== undefined;
/** The boxes per acceptance criterion, aligned to the criteria; picked elements left out. */
export const criterionItems = (items: EvidenceItem[]): EvidenceItem[] => items.filter((item) => !isElementItem(item));
export const elementItems = (items: EvidenceItem[]): ElementItem[] => items.filter(isElementItem);

/**
 * What a delivery stores (Orca F2): its own boxes first, then the picked elements already stored, which a delivery
 * does not replace. '' when there is neither, as before.
 */
export function withElements(boxes: EvidenceItem[], stored: unknown): string {
  const all = [...criterionItems(boxes), ...elementItems(readEvidence(stored))];
  return all.length ? JSON.stringify(all) : '';
}

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** A picked element read back from storage, where it was written already redacted; null when it is not one. */
function storedElement(raw: unknown): ElementDetail | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const box = (value.box && typeof value.box === 'object' ? value.box : {}) as Record<string, unknown>;
  const style = value.style && typeof value.style === 'object' && !Array.isArray(value.style)
    ? Object.fromEntries(Object.entries(value.style as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {};
  return {
    selector: text(value.selector, 500), html: text(value.html, 9000), style,
    box: { x: num(box.x), y: num(box.y), w: num(box.w), h: num(box.h) },
    origin: text(value.origin, 200), by: text(value.by, 200), at: text(value.at, 40),
  };
}

/** One stored item: a box, or a picked element (which only the server writes, after redaction). */
function storedItem(raw: unknown): EvidenceItem | null {
  const item = toItem(raw);
  if (!item || (raw as Record<string, unknown>).kind !== 'element') return item;
  const element = storedElement((raw as Record<string, unknown>).element);
  return element ? { ...item, kind: 'element', element } : null;
}

/**
 * One box from untrusted input (an API body or stored JSON); null when it is not an object. It never carries
 * `kind`/`element`: a picked element enters only through services/elementEvidence, which redacts it first.
 */
export function toItem(raw: unknown): EvidenceItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return {
    criterion: typeof value.criterion === 'string' ? value.criterion.trim().slice(0, 500) : '',
    na: value.na === true,
    text: typeof value.text === 'string' ? value.text.trim() : '',
    links: strings(value.links, MAX_LINKS),
    attachment_ids: strings(value.attachment_ids, MAX_FILES),
  };
}
