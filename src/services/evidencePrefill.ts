import { nowIso } from '../env';
import {
  EVIDENCE_TEXT_MAX, MAX_CRITERIA, criteriaOf, emptyEvidence, evidenceProblem, isEvidenceLink, toItem,
  type AcceptReviewDto, type AutoEvidenceItem, type AutoEvidenceKey, type EvidenceItem,
} from '../shared';
import { loadAcceptReview } from './acceptReview';
import { EVIDENCE_LABEL, buildEvidence, gatherFacts } from './autoEvidence';
import type { Ctx } from './context';
import { deliverAssistOn } from './deliverAssist';
import { parseEvidence, type ParsedEvidence } from './deliveryEvidence';
import { parseTestReport } from './testReport';

/**
 * RT-1533: before a delivery is checked, every evidence box the team left empty (or too thin) is filled from what the
 * hub already holds: what the last AI acceptance check saw on a criterion it found met (accept_review), and the
 * evidence it gathers itself (auto_evidence: PR/commit, deploy, post-release watch, tests) when the criterion is about
 * that kind of evidence. A box the team filled, or marked not applicable, is never changed. Behind deliverAssist.
 */

export const PREFILL_EVENT = 'evidence_prefilled';
const MAX_LINKS = 5;

export interface PrefillSources { review: AcceptReviewDto | null; auto: AutoEvidenceItem[] }
export interface Prefill { boxes: EvidenceItem[]; filled: number; complete: boolean }
export interface PrefillEvent { kind: string; detail: string }
export interface DeliveryEvidence { evidence: ParsedEvidence | null; events: PrefillEvent[] }

/** Which criteria a gathered item can stand for: only criteria that speak of that kind of evidence. */
const AUTO_HINTS: Partial<Record<AutoEvidenceKey, RegExp>> = {
  code: /\b(pr|pull request|commit|merge)\b|mã nguồn|source code/i,
  deploy: /\b(deploy\w*|production|prod|release)\b|triển khai|phát hành|bản chạy thật/i,
  canary: /\b(canary|monitor\w*)\b|sau phát hành|theo dõi|giám sát/i,
  tests: /\b(tests?|testing|vitest|e2e|unit|pytest)\b|kiểm thử|ca thử/i,
};

const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** The boxes lined up with the criteria as deliveryEvidence does: by criterion text when it matches, else by position. */
function align(criteria: string[], given: EvidenceItem[]): (EvidenceItem | undefined)[] {
  const byText = new Map(given.filter((item) => item.criterion).map((item) => [norm(item.criterion), item]));
  return criteria.map((criterion, index) => {
    const match = byText.get(norm(criterion)) ?? given[index];
    return match ? { ...match, criterion } : undefined;
  });
}

/** What the last AI check saw on this criterion, when it (or a person correcting it) found the criterion met. */
function reviewLine(review: AcceptReviewDto | null, criterion: string): string {
  const row = review?.rows.find((r) => norm(r.criterion) === norm(criterion));
  if (!review || !row || !row.evidence.trim()) return '';
  const met = row.override ? row.override.decision === 'met' : row.status === 'met';
  return met ? `Kiểm AI #${review.check_id} (lần bàn giao trước) đã thấy: ${row.evidence.trim()}` : '';
}

function autoLines(auto: AutoEvidenceItem[], criterion: string): { lines: string[]; links: string[] } {
  const used = auto.filter((i) => i.state === 'ok' && AUTO_HINTS[i.key]?.test(criterion));
  return {
    lines: used.map((i) => `Bằng chứng tự thu — ${EVIDENCE_LABEL[i.key]}: ${i.detail}`),
    links: used.flatMap((i) => (i.link && isEvidenceLink(i.link) ? [i.link] : [])),
  };
}

/** One box filled from the sources; null when the team's box stands as it is or the sources cannot complete it. */
function prefillBox(criterion: string, given: EvidenceItem | undefined, sources: PrefillSources): EvidenceItem | null {
  if (given && (given.na || !evidenceProblem(given))) return null;
  const auto = autoLines(sources.auto, criterion);
  const lines = [reviewLine(sources.review, criterion), ...auto.lines].filter(Boolean);
  if (lines.length === 0) return null;
  const base = given ?? emptyEvidence(criterion);
  const box: EvidenceItem = {
    ...base, criterion,
    text: [base.text, ...lines].filter(Boolean).join('\n').slice(0, EVIDENCE_TEXT_MAX),
    links: [...new Set([...base.links, ...auto.links])].slice(0, MAX_LINKS),
  };
  return evidenceProblem(box) ? null : box;
}

/** Pure: one box per criterion, the given ones kept and the gaps filled where the sources allow. */
export function prefillBoxes(criteria: string[], given: EvidenceItem[], sources: PrefillSources): Prefill {
  const aligned = align(criteria, given);
  let filled = 0;
  const boxes = criteria.map((criterion, index) => {
    const box = prefillBox(criterion, aligned[index], sources);
    if (!box) return aligned[index] ?? emptyEvidence(criterion);
    filled += 1;
    return box;
  });
  return { boxes, filled, complete: boxes.every((box) => !evidenceProblem(box)) };
}

export interface PrefillInput { evidence?: unknown; solution?: string; result?: string; verification?: string; tests?: unknown }

async function loadSources(ctx: Ctx, row: Record<string, unknown>, input: PrefillInput): Promise<PrefillSources> {
  const id = row.id as number;
  const text = [input.solution ?? row.solution, input.result ?? row.result, input.verification].map((v) => String(v ?? '')).join('\n');
  const [review, facts] = await Promise.all([
    loadAcceptReview(ctx, id),
    gatherFacts(ctx.env, id, { type: String(row.type ?? ''), text, tests: parseTestReport(input.tests) }),
  ]);
  return { review, auto: buildEvidence(facts).items };
}

/**
 * The evidence of a deliver: deliveryEvidence.parseEvidence as before, with the gaps prefilled while the assist is on.
 * Boxes the team sent, or boxes the prefill made complete, go through the usual validation (and file checks); when
 * the team sent none and some stay empty, the prefilled boxes are stored as they are, so a delivery that went through
 * before is never refused because of the assist.
 */
export async function deliveryEvidence(ctx: Ctx, row: Record<string, unknown>, input: PrefillInput, uploaders: string[]): Promise<DeliveryEvidence> {
  const id = row.id as number;
  const criteriaText = String(row.acceptance_criteria ?? '');
  const raw = input.evidence;
  const plain = async (): Promise<DeliveryEvidence> => ({ evidence: await parseEvidence(ctx, id, criteriaText, raw, uploaders), events: [] });
  const criteria = criteriaOf(criteriaText);
  const sent = Array.isArray(raw);
  if (criteria.length === 0 || (!sent && raw !== undefined && raw !== null)) return plain();
  if (!(await deliverAssistOn(ctx.env, Date.parse(nowIso())))) return plain();
  const given = sent ? (raw as unknown[]).slice(0, MAX_CRITERIA).map(toItem).filter((item): item is EvidenceItem => item !== null) : [];
  const prefill = prefillBoxes(criteria, given, await loadSources(ctx, row, input));
  if (prefill.filled === 0) return plain();
  const events = [{ kind: PREFILL_EVENT, detail: `Điền sẵn bằng chứng cho ${prefill.filled}/${criteria.length} tiêu chí từ kiểm AI trước và bằng chứng tự thu (RT-1533).` }];
  if (sent || prefill.complete) return { evidence: await parseEvidence(ctx, id, criteriaText, prefill.boxes, uploaders), events };
  return { evidence: { items: prefill.boxes, drafts: [] }, events };
}
