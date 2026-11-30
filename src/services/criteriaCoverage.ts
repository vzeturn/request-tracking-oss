// Verification coverage of acceptance criteria (RT-0862, ADR 0113). A delivery that says what was checked must account
// for every acceptance criterion: one line per criterion at least, and each criterion matched by a line that names its
// number ("1.", "(1)", "TC1", "tiêu chí 1") or shares enough of its words. Pure, so it is tested without a database.

export interface Criterion { number: number; text: string }
export interface Coverage { criteria: Criterion[]; lines: number; uncovered: Criterion[]; tooFewLines: boolean }

const BULLET = /^\s*(?:[-*•+]\s+|\[[ xX]?\]\s*)/;
const OWN_NUMBER = /^\s*(?:\(?(\d{1,2})[.):]|(?:ac|tc|tiêu chí|tieu chi|criterion|#)\s*(\d{1,2})\b[.):]?)\s*/i;
/** Short words that say nothing about which criterion a line is about. */
const STOP = new Set([
  'và', 'các', 'của', 'cho', 'với', 'được', 'đã', 'khi', 'trong', 'một', 'những', 'này', 'đó', 'thì', 'là', 'có', 'không',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'has', 'have', 'into', 'when', 'then', 'all',
]);
const MIN_SHARED = 2;
const MIN_SHARED_RATIO = 0.4;

/** Lower case without diacritics (đ → d), so "Phiếu" and "phieu" are the same word. */
const fold = (text: string): string => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase();

const FOLDED_STOP = new Set([...STOP].map(fold));
const words = (text: string): Set<string> =>
  new Set(fold(text).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !FOLDED_STOP.has(w)));

/** The criteria, one per non-empty line, each with its own number when it carries one, else its position. */
export function splitCriteria(text: string): Criterion[] {
  const lines = text.split(/\r?\n/).map((line) => line.replace(BULLET, '').trim()).filter((line) => line.length >= 3);
  return lines.map((line, index) => {
    const own = OWN_NUMBER.exec(line);
    const number = own ? Number(own[1] ?? own[2]) : index + 1;
    return { number, text: own ? line.slice(own[0].length).trim() || line : line };
  });
}

/** Whether `line` refers to criterion `number` by its number at the start ("1.", "(1)", "1)", "TC1:", "tiêu chí 1"). */
function namesNumber(line: string, number: number): boolean {
  const own = OWN_NUMBER.exec(line);
  return own !== null && Number(own[1] ?? own[2]) === number;
}

function sharesWords(line: string, criterion: Set<string>): boolean {
  if (criterion.size === 0) return false;
  const have = words(line);
  let shared = 0;
  for (const word of criterion) if (have.has(word)) shared += 1;
  return shared >= Math.min(MIN_SHARED, criterion.size) && shared / criterion.size >= MIN_SHARED_RATIO;
}

/**
 * How the verification (plus what is handed to the partner) covers the criteria. Empty criteria cover trivially.
 * Each verification line covers at most one criterion by keywords, so one long line cannot stand for all of them;
 * a line naming a criterion's number always covers that one.
 */
export function coverage(criteriaText: string, ...evidence: string[]): Coverage {
  const criteria = splitCriteria(criteriaText);
  const lines = evidence.flatMap((text) => text.split(/\r?\n/)).map((line) => line.replace(BULLET, '').trim()).filter((line) => line.length >= 3);
  if (criteria.length === 0) return { criteria, lines: lines.length, uncovered: [], tooFewLines: false };
  const used = new Set<number>();
  const covered = new Set<number>();
  criteria.forEach((criterion, index) => {
    const at = lines.findIndex((line) => namesNumber(line, criterion.number));
    if (at >= 0) { used.add(at); covered.add(index); }
  });
  criteria.forEach((criterion, index) => {
    if (covered.has(index)) return;
    const keys = words(criterion.text);
    const at = lines.findIndex((line, i) => !used.has(i) && sharesWords(line, keys));
    if (at >= 0) { used.add(at); covered.add(index); }
  });
  return {
    criteria, lines: lines.length,
    uncovered: criteria.filter((_, index) => !covered.has(index)),
    tooFewLines: lines.length < criteria.length,
  };
}

const clip = (text: string): string => {
  const bare = text.replace(/[.;:,\s]+$/, '');
  return bare.length > 120 ? `${bare.slice(0, 119)}…` : bare;
};

/** The refusal reason naming what is missing, or '' when every criterion is covered. */
export function coverageGap(result: Coverage): string {
  if (result.uncovered.length === 0 && !result.tooFewLines) return '';
  const parts: string[] = [];
  if (result.tooFewLines) parts.push(`có ${result.criteria.length} tiêu chí nghiệm thu nhưng phần kiểm tra chỉ có ${result.lines} dòng`);
  if (result.uncovered.length > 0) {
    parts.push(`chưa có dòng kiểm tra cho: ${result.uncovered.map((c) => `(${c.number}) ${clip(c.text)}`).join('; ')}`);
  }
  return `Phần tự kiểm tra chưa phủ hết tiêu chí nghiệm thu: ${parts.join('; ')}. Ghi mỗi tiêu chí một dòng, mở đầu bằng số của nó (ví dụ "1. …"), nêu nơi kiểm tra và điều đã thấy.`;
}
