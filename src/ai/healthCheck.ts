import type { MessageCreateParamsNonStreaming as BetaMessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { z } from 'zod';
import type { Env } from '../env';
import type { OpsClient, OpsResponse } from './opsAgent';
import { modelFor } from './models';
import { outputSchema } from './outputSchema';
import { cachedSystem } from './promptCache';
import { usageOf, type UsageRecord } from './usage';

/**
 * The hub's half-hourly self-check (RT-0357, ADR 0060). A cheap model reads the deterministic findings and a snapshot
 * of the hub and says whether something is wrong; when it is, or a serious finding could not be fixed, a stronger model
 * diagnoses it and drafts the fix request. No tools: both read only what the hub hands them.
 */

export const healthModel = (env: Env): string => modelFor(env, 'healthCheck.triage');
export const healthEscalateModel = (env: Env): string => modelFor(env, 'healthCheck.escalate');

const HealthVerdictSchema = z.object({
  verdict: z.enum(['ok', 'watch', 'problem']).describe(
    'ok: không có gì bất thường; watch: có dấu hiệu nhưng chưa ảnh hưởng công việc; problem: có việc bị kẹt hoặc một phần hệ thống không chạy.',
  ),
  summary: z.string().describe('Một hai câu tiếng Việt, nói thẳng điều gì đang sai hoặc "hệ thống ổn".'),
  escalate: z.boolean().describe('true khi cần model mạnh hơn chẩn đoán: nguyên nhân chưa rõ, lặp lại, hoặc phát hiện tự sửa không được.'),
  reason: z.string().describe('Vì sao cần (hoặc không cần) chẩn đoán sâu, một câu.'),
});
export type HealthVerdict = z.infer<typeof HealthVerdictSchema>;

const HealthDiagnosisSchema = z.object({
  diagnosis: z.string().describe('Nguyên nhân gốc theo bằng chứng trong dữ liệu, tiếng Việt, tối đa 6 câu.'),
  file_fix: z.boolean().describe('true khi cần sửa mã hoặc cấu hình (mở yêu cầu sửa); false khi việc đã tự hết hoặc chỉ cần theo dõi.'),
  project_id: z.string().describe('Dự án phải sửa; mặc định request-tracking (chính hub).'),
  title: z.string().describe('Tiêu đề yêu cầu sửa, 10-150 ký tự, nói rõ cái gì thay đổi.'),
  description: z.string().describe('Mô tả: hiện tượng, bằng chứng (mã yêu cầu, job, thời điểm), nguyên nhân, hướng sửa.'),
  acceptance_criteria: z.string().describe('Tiêu chí nghiệm thu, mỗi dòng một điều kiện kiểm được.'),
});
export type HealthDiagnosis = z.infer<typeof HealthDiagnosisSchema>;

export interface ModelAnswer<T> { value: T | null; usage: UsageRecord | null; model: string; stop: string }

function lastJson(content: OpsResponse['content']): unknown {
  const last = [...content].reverse().find((b) => b.type === 'text' && typeof b.text === 'string');
  return last ? JSON.parse(String(last.text)) : null;
}

/**
 * The request of one structured call. The system prompt is the stable prefix and is cached (RT-1689): the hub code
 * loop, the lesson and router sweeps and the health check send the same one call after call.
 */
export function askParams<T>(model: string, system: string, prompt: string, schema: z.ZodType<T>, maxTokens: number): BetaMessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: maxTokens,
    thinking: { type: 'adaptive' },
    system: cachedSystem(system),
    messages: [{ role: 'user', content: prompt }],
    output_config: { format: { type: 'json_schema', schema: outputSchema(schema) } },
  };
}

/** One structured call (also used by the signal sweep's judge, RT-0484). */
export async function ask<T>(
  client: OpsClient, model: string, system: string, prompt: string, schema: z.ZodType<T>, maxTokens: number,
): Promise<ModelAnswer<T>> {
  const response = await client.beta.messages.create(askParams(model, system, prompt, schema, maxTokens));
  return answerOf(model, response, usageOf(model, response.usage), schema);
}

/** Reads a structured answer (a synchronous call or a batch result, RT-1689); value null when it is not usable. */
export function answerOf<T>(
  model: string, response: Pick<OpsResponse, 'content' | 'stop_reason'>, usage: UsageRecord | null, schema: z.ZodType<T>,
): ModelAnswer<T> {
  const stop = response.stop_reason ?? 'unknown';
  if (stop !== 'end_turn') return { value: null, usage, model, stop };
  try {
    const parsed = schema.safeParse(lastJson(response.content));
    if (!parsed.success) console.warn(JSON.stringify({ event: 'model_answer_schema_mismatch', model, issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`) }));
    return { value: parsed.success ? parsed.data : null, usage, model, stop };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'health_answer_unreadable', model, error: String(error) }));
    return { value: null, usage, model, stop };
  }
}

const SYSTEM = [
  'Bạn là trợ lý vận hành của Request Tracking, hub điều phối yêu cầu cho các phiên AI (cloud và iMac).',
  'Mỗi 30 phút bạn tự đánh giá sơ hệ thống. Hub có lịch 5 phút chạy các job; phiên cloud nhận yêu cầu qua dispatcher;',
  'yêu cầu chờ chủ dự án được trả lời sẽ thành lịch "scheduled" đến hạn và phải được nhận lại ngay.',
  'Chỉ kết luận theo dữ liệu được đưa; không bịa. Trả lời bằng tiếng Việt.',
].join(' ');

export function triageHealth(client: OpsClient, env: Env, snapshot: string): Promise<ModelAnswer<HealthVerdict>> {
  return ask(client, healthModel(env), SYSTEM, `Ảnh chụp hệ thống và các phát hiện tự động:\n\n${snapshot}`, HealthVerdictSchema, 2_000);
}

export function diagnoseHealth(client: OpsClient, env: Env, snapshot: string, triage: string): Promise<ModelAnswer<HealthDiagnosis>> {
  const prompt = [
    'Lượt kiểm tra nhanh đã chuyển lên bạn để chẩn đoán sâu.',
    `Nhận định của lượt nhanh: ${triage}`,
    '',
    snapshot,
    '',
    'Tìm nguyên nhân gốc. Nếu cần sửa mã hoặc cấu hình, soạn một yêu cầu sửa đủ để một phiên AI khác làm mà không cần hỏi lại.',
  ].join('\n');
  return ask(client, healthEscalateModel(env), SYSTEM, prompt, HealthDiagnosisSchema, 8_000);
}
