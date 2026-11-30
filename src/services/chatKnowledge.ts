import type { ChatAnswerField, ChatKnowledgeItem } from '../ai/chat';
import { requestCode } from '../shared';
import { isStaff, scopedOrg, type Ctx } from './context';

/**
 * Lookup answers of the chat (RT-0579, ADR 0088): when a turn looks like a question, the server hands the model a
 * small context of what THIS person may already see, and afterwards checks that every source the model cites was really in that context.
 */
export const KNOWLEDGE_LIMITS = {
  /** Characters of one project's knowledge summary (staff) or public description (partners). */
  summaryChars: 1500,
  /** Characters of the whole context of one turn. */
  totalChars: 20_000,
  /** Request titles in one turn's context. */
  maxRequests: 20,
  /** Recent requests scanned for matching titles. */
  scanRequests: 500,
  titleChars: 160,
} as const;

/** Appended to an answer the server or the model is not sure of: it says so and offers the request flow. */
export const UNSURE_NOTE = 'Mình chưa chắc về điều này. Nếu cần, mình có thể giúp bạn tạo yêu cầu để đội kiểm tra.';

/** Cheap check, no model call: only a turn like this gets the lookup context (keeps the cost of other turns as before). */
const QUESTION: readonly RegExp[] = [
  /\?/u,
  /(^|\s)đã\s+có(\s|$)/iu,
  /(^|\s)có\s.*\schưa(\s|[.!]|$)/iu,
  /(^|\s)(ở|nằm ở)\s+đâu(\s|[.!]|$)/iu,
  /(^|\s)làm\s+(sao|thế nào|cách nào)(\s|$)/iu,
  /(^|\s)bao\s+giờ(\s|$)/iu,
  /(^|\s)(is|are)\s+there(\s|$)/iu,
  /^\s*(does|do|is|can|how|where|when)\s/iu,
];

export const looksLikeQuestion = (text: string): boolean => {
  const clean = text.normalize('NFC');
  return QUESTION.some((re) => re.test(clean));
};

/** Lower case without diacritics (NFD, marks stripped, đ → d), so "mau hop dong" matches "Mẫu hợp đồng". */
export const fold = (text: string): string =>
  text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase();

const STOP_WORDS = [
  'hệ', 'thống', 'đã', 'có', 'chưa', 'không', 'là', 'gì', 'nào', 'ở', 'đâu', 'nằm', 'làm', 'sao', 'thế', 'cách', 'bao', 'giờ',
  'thì', 'xong', 'cho', 'của', 'và', 'với', 'được', 'này', 'kia', 'cái', 'các', 'những', 'mình', 'tôi', 'bạn', 'em', 'anh',
  'chị', 'rồi', 'nhé', 'ạ', 'vậy', 'như', 'trong', 'trên', 'để', 'thể', 'một', 'nó', 'ai', 'hỏi', 'xem', 'muốn', 'cần',
  'the', 'a', 'an', 'is', 'are', 'there', 'does', 'do', 'it', 'of', 'to', 'in', 'for', 'and', 'or', 'any', 'can', 'how',
  'where', 'when', 'what', 'we', 'you', 'have', 'has', 'yet', 'already',
];
const STOP = new Set(STOP_WORDS.map(fold));

const words = (text: string): string[] => fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The folded words of a question that can match (stop words and single letters dropped, order kept, no repeats). */
export function questionKeywords(text: string): string[] {
  return [...new Set(words(text).filter((w) => w.length >= 2 && !STOP.has(w)))].slice(0, 12);
}

/** Statuses that mean the thing exists (or is about to): listed first, since they answer "đã có chưa". */
const DONE_FIRST: Record<string, number> = { accepted: 0, delivered: 1, in_progress: 2, approved: 3 };

interface ProjectRef { id: string; name: string }

function orgClause(ctx: Ctx): { sql: string; binds: string[] } {
  // The person's organisation is checked again here, so a project id passed in from elsewhere cannot widen the scope.
  const org = scopedOrg(ctx);
  return org === null ? { sql: '', binds: [] } : { sql: ' AND p.org = ?', binds: [org] };
}

/**
 * The lookup context of one question. Only projects in `projects` (the person's own list) AND in their organisation
 * are read. Knowledge summaries are internal (migration 0019, ADR 0017): only staff, who may read them through
 * getKnowledge, get them; a partner gets the project's public description instead. Request items are titles, codes
 * and status only, never descriptions, comments or e-mail addresses.
 */
export async function buildKnowledge(ctx: Ctx, projects: ProjectRef[], question: string): Promise<ChatKnowledgeItem[]> {
  const ids = projects.map((p) => p.id);
  if (ids.length === 0) return [];
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const marks = ids.map(() => '?').join(', ');
  const scope = orgClause(ctx);
  const keywords = questionKeywords(question);
  const hits = (text: string): number => {
    const own = new Set(words(text));
    return keywords.filter((k) => own.has(k)).length;
  };

  const { results: summaries } = await ctx.env.DB.prepare(isStaff(ctx)
    ? `SELECT k.project_id, k.summary FROM project_knowledge k JOIN projects p ON p.id = k.project_id
        WHERE k.project_id IN (${marks}) AND p.active = 1 AND k.summary != ''${scope.sql}`
    : `SELECT p.id AS project_id, COALESCE(p.description, '') AS summary FROM projects p
        WHERE p.id IN (${marks}) AND p.active = 1 AND COALESCE(p.description, '') != ''${scope.sql}`,
  ).bind(...ids, ...scope.binds).all<{ project_id: string; summary: string }>();
  const { results: rows } = await ctx.env.DB.prepare(
    `SELECT r.id, r.title, r.status, r.project_id FROM requests r JOIN projects p ON p.id = r.project_id
      WHERE r.project_id IN (${marks}) AND r.status != 'cancelled'${scope.sql} ORDER BY r.id DESC LIMIT ?`,
  ).bind(...ids, ...scope.binds, KNOWLEDGE_LIMITS.scanRequests).all<{ id: number; title: string; status: string; project_id: string }>();

  const need = Math.min(2, keywords.length);
  const requests = keywords.length === 0 ? [] : rows
    .map((row) => ({ row, score: hits(row.title) }))
    .filter((x) => x.score >= need)
    .sort((a, b) => (DONE_FIRST[a.row.status] ?? 9) - (DONE_FIRST[b.row.status] ?? 9) || b.score - a.score || b.row.id - a.row.id)
    .slice(0, KNOWLEDGE_LIMITS.maxRequests)
    .map(({ row }): ChatKnowledgeItem => {
      const code = requestCode(row.id);
      const title = row.title.slice(0, KNOWLEDGE_LIMITS.titleChars);
      return { id: code, kind: 'request', label: `${code} · ${title.slice(0, 80)}`, text: `${code} · ${title} · trạng thái ${row.status} · dự án ${names.get(row.project_id) ?? row.project_id}` };
    });

  // Summaries that share words with the question go first, so the budget drops the unrelated ones.
  const order = new Map(ids.map((id, i) => [id, i]));
  const ranked = summaries
    .map((s) => ({ s, score: hits(s.summary) }))
    .sort((a, b) => b.score - a.score || (order.get(a.s.project_id) ?? 0) - (order.get(b.s.project_id) ?? 0));
  let room = KNOWLEDGE_LIMITS.totalChars - requests.reduce((n, r) => n + r.text.length, 0);
  const items: ChatKnowledgeItem[] = [];
  for (const { s } of ranked) {
    const text = s.summary.slice(0, Math.min(KNOWLEDGE_LIMITS.summaryChars, room));
    if (text.length < Math.min(40, s.summary.length)) break;
    room -= text.length;
    items.push({ id: `project:${s.project_id}`, kind: 'project', label: names.get(s.project_id) ?? s.project_id, text });
  }
  return [...items, ...requests];
}

/** A source the page can link: a project's request list or a request the person can open. */
export interface ChatSourceView { id: string; kind: 'project' | 'request'; label: string; project_id?: string; request_id?: number }
export interface ChatAnswerView { confidence: 'high' | 'low'; sources: ChatSourceView[] }

/**
 * What the model's answer rests on, checked: a source id that was not in this turn's context is dropped and the
 * answer becomes `low`; an answer with no source left is `low` too.
 */
export function checkAnswer(answer: ChatAnswerField | undefined, items: ChatKnowledgeItem[]): ChatAnswerView {
  const known = new Map(items.map((item) => [item.id, item]));
  const cited = [...new Set(answer?.sources ?? [])];
  const sources = cited.flatMap((id): ChatSourceView[] => {
    const item = known.get(id);
    if (!item) return [];
    return [item.kind === 'request'
      ? { id, kind: 'request', label: item.label, request_id: Number(id.slice(3)) }
      : { id, kind: 'project', label: item.label, project_id: id.slice('project:'.length) }];
  });
  const sure = answer?.confidence === 'high' && sources.length > 0 && sources.length === cited.length;
  return { confidence: sure ? 'high' : 'low', sources };
}

/** The reply of an answer turn: an unsure one always says so and offers the request flow. */
export function answerReply(reply: string, view: ChatAnswerView): string {
  const text = reply.trim();
  if (view.confidence === 'high' && text) return text;
  return text.includes(UNSURE_NOTE) ? text : [text, UNSURE_NOTE].filter(Boolean).join('\n\n');
}
