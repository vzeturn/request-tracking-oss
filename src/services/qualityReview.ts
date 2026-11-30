import type { Env } from '../env';
import { requestCode } from '../shared';
import { fileProposal } from './aiLoop';
import { autonomyPause } from './autonomyPause';
import { getSetting, setSetting } from './settings';

/**
 * Quality self-review (RT-0885). Every accepted request (event `action:accept`) after a cursor is counted once; when
 * REVIEW_EVERY distinct requests are waiting, ONE approved review request is opened on the hub's own project, listing
 * them with the evidence to score (verification, test report, acceptance check, reopen count). The review is scored on
 * docs/QUALITY_SCORECARD.md at request level and done by a cloud session on the cheap models (no model call here).
 *
 * Bounds: the cron itself calls no model; at most one review is opened per run and only while no earlier review is
 * still open, so a long outage cannot pile up reviews; the cursor moves past exactly the REVIEW_EVERY requests listed.
 * Pause: setting `quality_review_paused` = '1', or the autonomy pause (checked here, not through PAUSABLE_JOBS: that
 * file is guarded by the golden gate and a job list change there would force a paid golden run).
 */

export const REVIEW_PROJECT = 'request-tracking';
export const REVIEW_EVERY = 20;
export const CURSOR_KEY = 'quality_review_cursor';
export const PAUSED_KEY = 'quality_review_paused';
export const TITLE_PREFIX = 'Đánh giá chất lượng';
const CLIP = 280;

export interface QualityRun { skipped?: 'paused' | 'not_enough' | 'review_open' | 'baseline'; waiting: number; filed: number | null }

interface Row { event_id: number; request_id: number; project_id: string; title: string; verification: string; test_report: string | null }

const clip = (text: string | null, max = CLIP): string => {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat || '(trống)';
};

async function maxAcceptEvent(env: Env): Promise<number> {
  return (await env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM events WHERE kind = 'action:accept'").first<number>('n')) ?? 0;
}

/** Accepted requests after the cursor, one per request (its first accept), oldest first, never a review itself. */
async function waitingBatch(env: Env, cursor: number, limit: number): Promise<Row[]> {
  const { results } = await env.DB.prepare(
    `SELECT MIN(e.id) AS event_id, r.id AS request_id, r.project_id, r.title, r.verification, r.test_report
     FROM events e JOIN requests r ON r.id = e.request_id
     WHERE e.kind = 'action:accept' AND e.id > ? AND r.title NOT LIKE ?
     GROUP BY r.id ORDER BY event_id LIMIT ?`,
  ).bind(cursor, `${TITLE_PREFIX}%`, limit).all<Row>();
  return results;
}

async function evidenceLine(env: Env, row: Row): Promise<string> {
  const check = await env.DB.prepare('SELECT state FROM accept_checks WHERE request_id = ? ORDER BY id DESC LIMIT 1').bind(row.request_id).first<string>('state');
  const reopens = (await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'action:reopen'").bind(row.request_id).first<number>('n')) ?? 0;
  return [
    `### ${requestCode(row.request_id)} — ${clip(row.title, 120)} (dự án ${row.project_id})`,
    `- Xác minh: ${clip(row.verification)}`,
    `- Kiểm thử: ${clip(row.test_report)}`,
    `- Kiểm nghiệm thu AI: ${check ?? 'chưa có'}`,
    `- Số lần mở lại: ${reopens}`,
  ].join('\n');
}

/** Cron entry: opens the review request when REVIEW_EVERY requests were accepted since the last one. */
export async function runQualityReview(env: Env, now: number): Promise<QualityRun> {
  if ((await getSetting(env, PAUSED_KEY)) === '1' || (await autonomyPause(env)).paused) return { skipped: 'paused', waiting: 0, filed: null };
  const at = new Date(now).toISOString();
  const raw = await getSetting(env, CURSOR_KEY);
  if (!raw) {
    // First run: history before the feature is not reviewed; count from now.
    await setSetting(env, CURSOR_KEY, String(await maxAcceptEvent(env)), at);
    return { skipped: 'baseline', waiting: 0, filed: null };
  }
  const cursor = Number(raw);
  if (!Number.isFinite(cursor)) throw new Error(`quality_review_cursor is not a number: ${raw}`);
  const batch = await waitingBatch(env, cursor, REVIEW_EVERY);
  if (batch.length < REVIEW_EVERY) return { skipped: 'not_enough', waiting: batch.length, filed: null };
  const open = await env.DB.prepare(
    "SELECT id FROM requests WHERE project_id = ? AND title LIKE ? AND status NOT IN ('accepted', 'rejected', 'cancelled') LIMIT 1",
  ).bind(REVIEW_PROJECT, `${TITLE_PREFIX}%`).first<number>('id');
  if (open !== null) return { skipped: 'review_open', waiting: batch.length, filed: null };
  const lines = await Promise.all(batch.map((row) => evidenceLine(env, row)));
  const head = batch[0];
  const tail = batch[batch.length - 1];
  if (!head || !tail) throw new Error('quality review batch is empty');
  const first = requestCode(head.request_id);
  const last = requestCode(tail.request_id);
  const filed = await fileProposal(env, {
    project_id: REVIEW_PROJECT,
    title: `${TITLE_PREFIX} ${REVIEW_EVERY} yêu cầu hoàn tất (${first}–${last})`,
    description: [
      `Rà chất lượng ${REVIEW_EVERY} yêu cầu accepted kể từ lần đánh giá trước, theo thang 12 chiều của docs/QUALITY_SCORECARD.md, ở mức yêu cầu: bằng chứng đủ không, test có chạy không, có hồi quy/mở lại không.`,
      'Cách làm (chi phí thấp: dùng Haiku/Sonnet, không dùng opus, không chạy lại test): đọc danh sách dưới đây, `get_request` từng mã khi cần xem bằng chứng đầy đủ, chấm từng chiều, nêu bài học.',
      lines.join('\n\n'),
    ].join('\n\n'),
    business_reason: 'Hub tự rà chất lượng sau mỗi 20 yêu cầu hoàn tất để lỗi lặp lại bị bắt sớm và biến thành bài học, không chờ chủ dự án phát hiện.',
    acceptance_criteria: [
      '1. Báo cáo Artifact chấm điểm theo 12 chiều của thang QUALITY_SCORECARD cho lô yêu cầu trên, mỗi điểm có bằng chứng (mã yêu cầu).',
      '2. Mỗi bài học mới ghi vào sổ bài học (lessons) của dự án.',
      '3. Lỗi lặp lại ở từ 2 yêu cầu trở lên mở thành yêu cầu sửa riêng.',
    ].join('\n'),
    owner_provides: '',
    priority: 'low',
    approveNow: true,
    roadmap: true, // origin ai_roadmap is the path that files an approved request (requests.ts roadmapGo)
    footer: '_Yêu cầu tự đánh giá chất lượng của hub (RT-0885): đã duyệt, chi phí AI thấp; tạm dừng bằng setting quality_review_paused = 1._',
  });
  // A failed filing keeps the cursor, so the next run retries the same batch.
  if (filed.id === null && filed.reason !== 'duplicate') throw new Error(`quality review not filed: ${filed.reason}`);
  await setSetting(env, CURSOR_KEY, String(tail.event_id), at);
  console.info(JSON.stringify({ event: 'quality_review_filed', request: filed.id, duplicate_of: filed.duplicateOf, first, last, cursor: tail.event_id }));
  return { waiting: batch.length, filed: filed.id };
}
