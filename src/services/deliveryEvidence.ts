import { invalid } from '../env';
import { MAX_CRITERIA, criteriaOf, evidenceProblem, toItem, type EvidenceItem } from '../shared';
import type { Ctx } from './context';

/**
 * Evidence per acceptance criterion on a delivery (RT-0396). The web form always sends one box per criterion; an agent
 * may send it through MCP. Every box must hold evidence or "not applicable" with a reason, and its files must already
 * be in this request's attachment store (drafts of the sender, or files already posted): nothing is fetched from or
 * sent to anywhere else.
 */

export interface ParsedEvidence {
  items: EvidenceItem[];
  /** Draft files of the sender used as evidence: they are posted with the delivery note. */
  drafts: string[];
}

const UUID = /^[0-9a-f-]{36}$/;
const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** Lines up the boxes with the request's criteria: by criterion text when it matches, else by position. */
function alignToCriteria(criteria: string[], given: EvidenceItem[]): (EvidenceItem | undefined)[] {
  const byText = new Map(given.filter((item) => item.criterion).map((item) => [norm(item.criterion), item]));
  return criteria.map((criterion, index) => {
    const match = byText.get(norm(criterion)) ?? given[index];
    return match ? { ...match, criterion } : undefined;
  });
}

export async function parseEvidence(
  ctx: Ctx, requestId: number, acceptanceCriteria: string, raw: unknown, uploaders: string[],
): Promise<ParsedEvidence | null> {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw invalid('Bằng chứng theo tiêu chí phải là một danh sách.', { evidence: 'Danh sách không hợp lệ.' });
  const given = raw.slice(0, MAX_CRITERIA).map(toItem).filter((item): item is EvidenceItem => item !== null);
  const criteria = criteriaOf(acceptanceCriteria);
  // A request without written criteria takes the boxes as they come, each named by its own criterion.
  const aligned = criteria.length > 0 ? alignToCriteria(criteria, given) : given.filter((item) => item.criterion);
  const fields: Record<string, string> = {};
  aligned.forEach((item, index) => {
    const problem = evidenceProblem(item);
    if (problem) fields[`evidence.${index}`] = problem;
  });
  if (aligned.length === 0) fields.evidence = 'Cần ít nhất một tiêu chí kèm bằng chứng.';
  if (Object.keys(fields).length > 0) {
    const count = Object.keys(fields).length;
    throw invalid(`Còn ${count} tiêu chí thiếu bằng chứng.`, fields);
  }
  const items = aligned as EvidenceItem[];
  const ids = [...new Set(items.flatMap((item) => item.attachment_ids))];
  if (ids.some((id) => !UUID.test(id))) throw invalid('Tệp bằng chứng không hợp lệ.', { evidence: 'Mã tệp không hợp lệ.' });
  const drafts = await checkFiles(ctx, requestId, ids, uploaders);
  return { items, drafts };
}

/** Every file must belong to this request: a draft of the sender or a file already posted. Returns the drafts. */
async function checkFiles(ctx: Ctx, requestId: number, ids: string[], uploaders: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await ctx.env.DB.prepare(
    `SELECT id, draft, uploaded_by FROM attachments WHERE request_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
  ).bind(requestId, ...ids).all<{ id: string; draft: number; uploaded_by: string }>();
  const usable = new Map(rows.results
    .filter((row) => row.draft === 0 || uploaders.includes(row.uploaded_by))
    .map((row) => [row.id, row.draft === 1]));
  const missing = ids.filter((id) => !usable.has(id));
  if (missing.length > 0) {
    throw invalid('Có tệp bằng chứng không thuộc yêu cầu này.', { evidence: 'Tải tệp lên chính yêu cầu này rồi gắn lại.' });
  }
  return ids.filter((id) => usable.get(id) === true);
}

/** The note a delivery gets when only evidence files were sent with it, so the files have a reply to belong to. */
export const EVIDENCE_NOTE = 'Bằng chứng theo từng tiêu chí kèm theo bàn giao.';
