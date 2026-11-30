import { z } from 'zod';
import type { Env } from '../env';
import { answerOf, ask, askParams, type ModelAnswer } from './healthCheck';
import type { BatchItem } from './batch';
import { modelFor } from './models';
import type { OpsClient, OpsResponse } from './opsAgent';
import type { UsageRecord } from './usage';
import { UNTRUSTED_RULE, untrusted } from './untrusted';

/**
 * Lesson book (RT-0507): one cheap call per rework event (a reopen, an AI acceptance send-back, a health-check stall
 * fix) turns it into a structured lesson. The model reuses a known pattern slug when the cause matches, so repeats are
 * counted and a pattern seen on three requests files one fix request.
 */

const lessonModel = (env: Env): string => modelFor(env, 'lessons');

export const LESSON_TARGETS = ['rule', 'brief', 'health_check', 'code'] as const;
export type LessonTarget = (typeof LESSON_TARGETS)[number];

const LessonOutSchema = z.object({
  pattern: z.string().describe(
    'Mã mẫu lỗi dạng kebab-case tiếng Anh, 3-48 ký tự (vd. missing-screenshots, deliver-without-verification). ' +
    'Nếu nguyên nhân trùng một mẫu đã biết trong danh sách thì dùng lại đúng mã đó.',
  ),
  title: z.string().describe('Tên chung của mẫu lỗi, tiếng Việt, tối đa 100 ký tự; không nhắc mã yêu cầu hay tên dự án cụ thể.'),
  cause: z.string().describe('Nguyên nhân gốc theo dữ liệu được đưa, tiếng Việt, 1-2 câu.'),
  rule: z.string().describe('Luật đề xuất để lần sau không lặp lại, viết như một chỉ dẫn ngắn cho phiên làm việc, tiếng Việt, tối đa 240 ký tự.'),
  target: z.enum(LESSON_TARGETS).describe(
    'Nơi cần sửa: rule = quy tắc làm việc của phiên AI; brief = nội dung brief giao việc; health_check = hub tự kiểm tra/điều phối; code = mã sản phẩm của dự án.',
  ),
});
export type LessonOut = z.infer<typeof LessonOutSchema>;

export interface LessonInput {
  source: 'reopen' | 'sendback' | 'health_fix';
  project: string;
  code: string;
  title: string;
  type: string;
  /** Why it came back: the reopen note, the send-back table or the health fix detail (untrusted for reopens). */
  reason: string;
  /** Known patterns of the hub and the project, most hit first, so the model reuses a slug. */
  known: { pattern: string; title: string; hits: number }[];
}

const SOURCE_TEXT: Record<LessonInput['source'], string> = {
  reopen: 'Người dùng mở lại / gửi trả một yêu cầu đã bàn giao',
  sendback: 'Trợ lý AI kiểm tra nghiệm thu gửi trả bàn giao vì chưa đạt tiêu chí',
  health_fix: 'Hub tự kiểm tra sức khoẻ phải gỡ một yêu cầu bị tắc hàng',
};

const SYSTEM = [
  'Bạn rút bài học vận hành cho Request Tracking, hub điều phối các phiên AI làm yêu cầu của nhiều dự án.',
  'Mỗi lần một yêu cầu phải làm lại hoặc bị tắc, bạn viết một bài học ngắn: mẫu lỗi, nguyên nhân, luật đề xuất.',
  'Ưu tiên dùng lại mã mẫu đã biết khi cùng nguyên nhân để đếm được số lần lặp; chỉ tạo mã mới khi thật sự khác.',
  'Chỉ kết luận theo dữ liệu được đưa, không bịa. Trả lời bằng tiếng Việt (trừ mã mẫu).',
  UNTRUSTED_RULE,
].join(' ');

function lessonPrompt(input: LessonInput): string {
  const known = input.known.length
    ? input.known.map((k) => `- ${k.pattern}: ${k.title} (${k.hits} lần)`).join('\n')
    : '(chưa có)';
  return [
    `Sự kiện: ${SOURCE_TEXT[input.source]}.`,
    `Dự án: ${input.project}; yêu cầu ${input.code} (${input.type}).`,
    untrusted('request_title', input.title),
    'Lý do / chi tiết:',
    untrusted(input.source === 'health_fix' ? 'health_check' : 'reopen_note', input.reason.slice(0, 3000) || '(không có ghi chú)'),
    '',
    'Mẫu lỗi đã biết (của hub và của dự án này):',
    known,
  ].join('\n');
}

const LESSON_MAX_TOKENS = 1_500;

export function draftLesson(client: OpsClient, env: Env, input: LessonInput): Promise<ModelAnswer<LessonOut>> {
  return ask(client, lessonModel(env), SYSTEM, lessonPrompt(input), LessonOutSchema, LESSON_MAX_TOKENS);
}

/** The same call as draftLesson, as a Message Batch request (RT-1689). */
export function lessonRequest(env: Env, input: LessonInput): { model: string; params: BatchItem['params'] } {
  const model = lessonModel(env);
  return { model, params: askParams(model, SYSTEM, lessonPrompt(input), LessonOutSchema, LESSON_MAX_TOKENS) };
}

/** Reads a batch answer to lessonRequest. */
export function readLesson(model: string, response: Pick<OpsResponse, 'content' | 'stop_reason'>, usage: UsageRecord | null): ModelAnswer<LessonOut> {
  return answerOf(model, response, usage, LessonOutSchema);
}

/** Normalises a model slug: lower-case kebab, 3-48 chars; empty when nothing usable is left. */
export function normalisePattern(raw: string): string {
  const slug = raw.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
  return slug.length >= 3 ? slug : '';
}
