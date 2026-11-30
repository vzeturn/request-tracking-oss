import { z } from 'zod';
import type { Env } from '../env';
import type { CodeTask } from './codeAgent';
import { ask, type ModelAnswer } from './healthCheck';
import { modelFor } from './models';
import type { OpsClient } from './opsAgent';
import { UNTRUSTED_RULE_VI, untrusted } from './untrusted';

/**
 * RT-1624 (ADR 0165, "Risky lane"): the independent review of a risky hub code job. A separate call on the top tier with
 * a fresh context: it sees the request, its acceptance criteria, the changed files, the test command that passed and the
 * final diff, never the coder's turns or reasoning. Its JSON verdict gates the merge (src/services/hubCodeRisky.ts).
 */

export const ReviewSchema = z.object({
  approve: z.boolean().describe('true only when the change does what the request asks, is tested and is safe to merge as it is.'),
  summary: z.string().describe('One to three sentences in Vietnamese: what the change does and why it is or is not approved.'),
  findings: z.array(z.object({
    severity: z.enum(['blocker', 'major', 'minor']).describe('blocker/major: must be fixed before merge; minor: may merge.'),
    path: z.string().describe('Repo path the finding is about; "" when it is about the whole change.'),
    issue: z.string().describe('In Vietnamese: what is wrong and what to change, concrete enough to fix in one round.'),
  })).describe('Problems found; [] when there are none.'),
});
export type Review = z.infer<typeof ReviewSchema>;

export interface ReviewInput {
  task: CodeTask; files: string[]; diff: string; truncated: boolean; testCmd: string;
  /** 1 for the first review, 2 after the fix round; `previous` holds the findings of round 1 then. */
  round: number; rounds: number; previous: string;
}

const SYSTEM = [
  'Bạn là người duyệt mã độc lập của hub Request Tracking. Một mô hình khác đã sửa mã cho một yêu cầu đã được duyệt, trong làn rủi ro (tiền, di trú dữ liệu, tích hợp);',
  'thay đổi của nó chỉ được merge khi bạn duyệt. Bạn không thấy quá trình làm, chỉ thấy yêu cầu, tiêu chí nghiệm thu, danh sách tệp, lệnh kiểm thử đã đạt và diff cuối.',
  'Duyệt như một kỹ sư cấp cao khó tính: thay đổi có làm đúng và đủ điều yêu cầu và tiêu chí nêu không, có ngoài phạm vi không, có lỗi logic không.',
  'Mã tiền: dùng kiểu tiền của kho (số nguyên đơn vị nhỏ nhất hoặc decimal, không số thực dấu phẩy động), làm tròn đúng chỗ và đúng chiều, tổng cộng khớp, xử lý số âm, huỷ/void, hoàn tiền;',
  'phải có kiểm thử cho làm tròn, tổng, số âm và đường huỷ/void; thiếu kiểm thử cho logic tiền mới là lỗi major.',
  'Migration: tệp mới với số thứ tự kế tiếp, không sửa migration cũ đã chạy, chỉ thêm (không xoá hay đổi kiểu cột, không đổi tên, không xoá dữ liệu), cột mới cho phép null hoặc có mặc định;',
  'Postgres: SET lock_timeout, CREATE INDEX CONCURRENTLY cho bảng lớn; mã đọc phải chạy được cả trước và sau migration.',
  'Tích hợp: lỗi của dịch vụ ngoài được xử lý (thời gian chờ, thử lại hợp lý, không nuốt lỗi), không lộ khoá bí mật, không ghi cứng URL hay khoá.',
  'Chung: SQL có tham số, không nuốt lỗi (catch rỗng, lỗi thành danh sách rỗng), không có bí mật trong mã, kiểm thử thật sự kiểm hành vi mới.',
  'Diff bị cắt: không duyệt nếu phần không thấy có thể chứa logic tiền hay migration; ghi finding nói rõ.',
  'approve = true chỉ khi không còn finding blocker hay major. Finding phải cụ thể (tệp, điều sai, cách sửa) để sửa được trong một lượt.',
  'Lượt duyệt lại: kiểm từng điểm của lượt trước đã được sửa chưa, và thay đổi mới có gây lỗi khác không.',
  'Luôn trả đúng một đối tượng JSON theo schema, không viết gì ngoài JSON.',
  UNTRUSTED_RULE_VI,
].join(' ');

/** The diff the reviewer reads; the runner caps its own diff too (`truncated`). */
export const REVIEW_DIFF_CHARS = 80_000;

export function reviewPrompt(input: ReviewInput): string {
  const { task } = input;
  const cut = input.truncated || input.diff.length > REVIEW_DIFF_CHARS;
  return [
    `Lượt duyệt ${input.round}/${input.rounds}.`,
    'Yêu cầu đã được duyệt:',
    untrusted('request', [`Mã: ${task.code}`, `Tiêu đề: ${task.title}`, `Mô tả:\n${task.description}`, `Tiêu chí nghiệm thu:\n${task.criteria || '(không có)'}`].join('\n')),
    '', `Tệp đổi (${input.files.length}):`, untrusted('repo-files', input.files.join('\n')),
    '', `Kiểm thử đã đạt sau lần sửa cuối: ${input.testCmd || '(không có)'}`,
    ...(input.previous ? ['', 'Các điểm của lượt duyệt trước (kiểm đã sửa chưa):', untrusted('review', input.previous)] : []),
    '', `Diff cuối${cut ? ' (bị cắt, không phải toàn bộ thay đổi)' : ''}:`, untrusted('diff', input.diff.slice(0, REVIEW_DIFF_CHARS)),
    '', 'Trả verdict JSON.',
  ].join('\n');
}

export function askReview(client: OpsClient, env: Env, input: ReviewInput): Promise<ModelAnswer<Review>> {
  return ask(client, modelFor(env, 'hubCode.review'), SYSTEM, reviewPrompt(input), ReviewSchema, 16_000);
}
