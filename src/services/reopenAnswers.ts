import { invalid, type Env } from '../env';
import type { AcceptReviewDto } from '../shared';
import { failingLines, type FailingLine } from './acceptReview';
import { proofMode } from './deliverProof';
import type { GateEvent } from './siteCheck';
import { getSetting } from './settings';

/**
 * RT-1420: a deliver after a reopen answers the latest AI check line by line. Each line the check left not met (people's
 * corrections counted) gets its own line in verification or partner_check, starting with its number in the check's
 * table: "AI 2: what changed and where the evidence is". Setting `reopen_answer_gate`: "refuse" (default), "flag", "off".
 */
export const REOPEN_GATE_KEY = 'reopen_answer_gate';
const ANSWER_MIN = 10;
/** "AI 2: …", "- AI#2 — …", "(AI-2) …", "ai 2) …". */
const MARK = /^\s*(?:[-*•+]\s*)?\(?\s*ai\s*[#-]?\s*(\d{1,2})\s*\)?\s*[:.)\-–—]?\s*(.*)$/i;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The AI line numbers that `texts` answer, each with an answer of at least ANSWER_MIN characters. */
export function answeredLines(...texts: string[]): Set<number> {
  const out = new Set<number>();
  for (const line of texts.flatMap((t) => t.split(/\r?\n/))) {
    const hit = MARK.exec(line);
    if (hit && (hit[2] ?? '').trim().length >= ANSWER_MIN) out.add(Number(hit[1]));
  }
  return out;
}

export function unanswered(failing: FailingLine[], ...texts: string[]): FailingLine[] {
  const answered = answeredLines(...texts);
  return failing.filter((f) => !answered.has(f.line));
}

/** Throws INVALID when the gate refuses; otherwise returns the events to record with the delivery. */
export async function reopenAnswerGate(env: Env, requestId: number, review: AcceptReviewDto | null, texts: string[]): Promise<GateEvent[]> {
  if (!review) return [];
  const failing = failingLines(review.rows);
  if (failing.length === 0) return [];
  const gate = proofMode(await getSetting(env, REOPEN_GATE_KEY));
  if (gate === 'off') return [];
  const reopened = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'action:reopen'")
    .bind(requestId).first<{ n: number }>();
  const reopens = reopened?.n ?? 0;
  if (reopens === 0) return [];
  const open = unanswered(failing, ...texts);
  if (open.length === 0) {
    return [{ kind: 'deliver_reopen_answers', detail: `Đã trả lời ${failing.length} dòng chưa đạt của kiểm AI #${review.check_id}` }];
  }
  const message = clip(
    `Yêu cầu đã mở lại ${reopens} lần: lần bàn giao này phải trả lời từng dòng chưa đạt của kiểm AI gần nhất (#${review.check_id}). ` +
    `Còn thiếu: ${open.map((f) => `AI ${f.line} (${clip(f.criterion, 80)}${f.needed ? `; cần: ${clip(f.needed, 120)}` : ''})`).join('; ')}. ` +
    'Thêm vào verification (hoặc partner_check cho phần chỉ đối tác kiểm được) mỗi dòng một câu bắt đầu bằng "AI <số>:" nói đã sửa gì và bằng chứng ở đâu (RT-1420).',
    2000,
  );
  if (gate === 'flag') return [{ kind: 'deliver_reopen_unanswered', detail: message }];
  throw invalid(message, { verification: message });
}
