import { z } from 'zod';
import type { Env } from '../env';
import type { OpsClient } from './opsAgent';
import { ask, type ModelAnswer } from './healthCheck';
import { modelFor } from './models';
import { UNTRUSTED_RULE_VI, untrusted } from './untrusted';

/**
 * RT-1527 (ADR 0164): when a question waiting on the owner has no clear recommended option, the cheap triage model picks
 * one of the options the hub may take. It only chooses; the hard-stop guards ran before and the sweep checks the index.
 */
export const WaitPickSchema = z.object({
  index: z.number().int().describe('Số thứ tự (bắt đầu từ 0) của phương án chọn, chỉ trong danh sách được phép.'),
  reason: z.string().describe('Lý do ngắn (tiếng Việt, tối đa 200 ký tự) vì sao phương án này đúng thực hành tốt nhất.'),
});
export type WaitPick = z.infer<typeof WaitPickSchema>;

const SYSTEM = [
  'Bạn là AI hub của Request Tracking, đang trả lời thay chủ dự án một câu hỏi trong thẩm quyền của AI (chế độ chủ dự án).',
  'Chọn đúng một phương án trong danh sách được phép, theo thực hành tốt nhất: an toàn, ít rủi ro, làm tiếp được ngay, không tốn tiền mới.',
  'Không chọn phương án là việc chủ dự án tự tay làm. Chỉ trả về số thứ tự và lý do ngắn.',
  UNTRUSTED_RULE_VI,
].join(' ');

export const waitPickPrompt = (note: string, options: string[], allowed: number[]): string =>
  `Câu hỏi:\n${untrusted('waiting_note', note)}\n\nPhương án:\n${untrusted('waiting_options', options.map((o, i) => `${i}. ${o}`).join('\n'))}\n\nĐược phép chọn: ${allowed.join(', ')}`;

export const waitPickModel = (env: Env): string => modelFor(env, 'triager.simple');

export function pickWaitOption(client: OpsClient, env: Env, note: string, options: string[], allowed: number[]): Promise<ModelAnswer<WaitPick>> {
  return ask(client, waitPickModel(env), SYSTEM, waitPickPrompt(note, options, allowed), WaitPickSchema, 1_500);
}
