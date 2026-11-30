import { z } from 'zod';
import type { Env } from '../env';
import type { OpsClient, OpsResponse } from './opsAgent';
import { jobRoute, modelFor, type JobRoute } from './models';
import { outputSchema } from './outputSchema';
import { usageOf, type UsageRecord } from './usage';

/**
 * Weekly self-improvement (ADR 0029): one model call reads last week's signals of the hub's AI and proposes at most
 * four upgrades (one may come from scoring the platform itself, RT-0182), of the hub itself or of the project whose console, tools, environment or key is missing.
 */

export const MAX_PROPOSALS = 7;
export const MAX_LESSONS = 3;
/**
 * Output ceiling of the weekly call. Adaptive thinking shares it with the JSON answer: 12k was used up on 2026-11-20
 * (stop_reason max_tokens, no assessment saved, RT-0318), so the answer gets ample room.
 */
export const IMPROVE_MAX_TOKENS = 32_000;
/**
 * Client for the weekly call: a long answer at ~60-80 tokens/s outlasts the shared 300 s timeout, and a retry would bill
 * the call twice while the week is already claimed, so it gets 8 minutes and no retry (RT-0318 review).
 */
export const IMPROVE_CLIENT = { timeoutMs: 480_000, maxRetries: 0, lane: 'background', gateway: true } as const;

export const ProposalSchema = z.object({
  project_id: z.string().describe('Mã dự án nhận đề xuất, lấy đúng từ danh sách dự án: request-tracking cho chính hệ thống; dự án quản lý công cụ/khoá/môi trường đang thiếu khi cần cấp những thứ đó.'),
  title: z.string().describe('Tiêu đề ngắn (5–120 ký tự), nói rõ việc cần làm.'),
  description: z.string().describe('Mô tả: vấn đề thấy được trong tuần, việc cần làm, và nếu cần khoá/môi trường/quyền truy cập thì cần chính xác cái gì và để làm gì.'),
  business_reason: z.string().describe('Lợi ích: tiết kiệm công, nhanh hơn, ít lỗi hơn; dựa trên số liệu tín hiệu.'),
  acceptance_criteria: z.string().describe('Tiêu chí nghiệm thu, mỗi dòng một tiêu chí kiểm tra được.'),
  owner_provides: z.string().describe('Chủ dự án cần cung cấp gì (khoá, môi trường, quyền truy cập); rỗng nếu không cần.'),
  priority: z.enum(['low', 'normal', 'high']).describe('high chỉ khi đang chặn việc thật.'),
  roadmap_stage: z.number().int().default(0).describe('Việc lộ trình (RT-0556): seq của chặng nhận việc; -1 = chặng mới trong next_stage; 0 = không thuộc lộ trình. Chỉ việc của dự án request-tracking.'),
  tags: z.array(z.string()).default([]).describe('Nhãn việc lộ trình: "s:<khung chuẩn>" và/hoặc "f:<trục tương lai>"; ít nhất một nhãn khi roadmap_stage khác 0.'),
  needs_owner: z.boolean().default(false).describe('true khi việc cần chi tiền mới, đụng pháp lý/hợp đồng, hoặc thao tác không đảo ngược trên dữ liệu khách: chỉ đề xuất, chờ chủ dự án.'),
});
export type ProposalOut = z.infer<typeof ProposalSchema>;

export const ScoreSchema = z.object({
  dimension: z.string().describe('Mã tiêu chí, lấy đúng từ thang đánh giá nền tảng.'),
  score: z.number().describe('0–5: 0 chưa có, 3 đạt chuẩn phổ biến, 5 dẫn đầu so với sản phẩm tốt nhất hiện nay.'),
  evidence: z.string().describe('Bằng chứng cụ thể từ ảnh chụp mã nguồn hoặc số liệu; không có bằng chứng thì nói rõ là chưa thấy.'),
  gap: z.string().describe('Điều còn thiếu để lên điểm cao hơn, dẫn mã kiến thức/tiêu chuẩn; rỗng nếu 5.'),
});

export const LessonSchema = z.object({
  area: z.enum(['graphic', 'ux', 'software', 'project']).describe('Lĩnh vực: đồ họa, trải nghiệm, phần mềm, dự án.'),
  lesson: z.string().describe('Một bài học áp dụng được cho nền tảng, rút từ số liệu tuần này hoặc từ kiến thức đã có (≤ 200 ký tự).'),
  source: z.string().describe('Mã kiến thức/tiêu chuẩn hoặc mã yêu cầu làm căn cứ.'),
});

export const NextStageSchema = z.object({
  name: z.string().describe('Tên chặng, ví dụ "Chặng 4".'),
  horizon: z.string().describe('Khung thời gian, ví dụ "12–18 tháng".'),
  theme: z.string().describe('Chủ đề một dòng.'),
  gate: z.string().describe('Điều kiện mở chặng, đo được.'),
});

export const ImproveSchema = z.object({
  assessment: z.array(ScoreSchema).default([]).describe('Chấm điểm nền tảng theo từng tiêu chí của thang đánh giá.'),
  lessons: z.array(LessonSchema).default([]).describe('Tối đa 3 bài học mới tuần này; rỗng nếu không có gì mới.'),
  next_stage: NextStageSchema.nullable().default(null).describe('Chặng kế tiếp của lộ trình; null trừ khi lộ trình báo chặng cuối còn ít việc.'),
  proposals: z.array(ProposalSchema).describe(`Tối đa ${MAX_PROPOSALS} đề xuất có giá trị nhất; rỗng nếu tuần này không có tín hiệu đáng làm.`),
});
export type ImproveOut = z.infer<typeof ImproveSchema>;

export const improveModel = (env: Env): string => modelFor(env, 'selfImprove');

export interface ImproveRun {
  proposals: ProposalOut[]; assessment: ImproveOut['assessment']; lessons: ImproveOut['lessons']; next_stage: ImproveOut['next_stage'];
  stop: string; usage: UsageRecord; model: string;
  /** The routed job (ADR 0064), for recordUsage. */
  job: JobRoute;
}

const EMPTY: ImproveOut = { assessment: [], lessons: [], next_stage: null, proposals: [] };

function readOutput(content: OpsResponse['content']): ImproveOut {
  const last = [...content].reverse().find((b) => b.type === 'text' && typeof b.text === 'string');
  if (!last) return EMPTY;
  try {
    const parsed = ImproveSchema.safeParse(JSON.parse(String(last.text)));
    if (!parsed.success) {
      console.warn(JSON.stringify({ event: 'improve_output_invalid', issues: parsed.error.issues.length }));
      return EMPTY;
    }
    const out = parsed.data;
    return { assessment: out.assessment, lessons: out.lessons.slice(0, MAX_LESSONS), next_stage: out.next_stage, proposals: out.proposals.slice(0, MAX_PROPOSALS) };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'improve_output_unreadable', error: String(error) }));
    return EMPTY;
  }
}

/** Exactly one API call, no tools. */
export async function runImproveModel(client: OpsClient, model: string, system: string, prompt: string): Promise<ImproveRun> {
  const response = await client.beta.messages.create({
    model,
    max_tokens: IMPROVE_MAX_TOKENS,
    thinking: { type: 'adaptive' },
    system,
    messages: [{ role: 'user', content: prompt }],
    output_config: { format: { type: 'json_schema', schema: outputSchema(ImproveSchema) } },
  });
  const usage = usageOf(model, response.usage);
  const stop = response.stop_reason ?? 'unknown';
  const out = stop === 'end_turn' ? readOutput(response.content) : EMPTY;
  if (stop !== 'end_turn') console.warn(JSON.stringify({ event: stop === 'max_tokens' ? 'improve_output_cut' : 'improve_output_stopped', stop, output_tokens: response.usage?.output_tokens ?? null }));
  return { ...out, stop, usage, model, job: jobRoute('selfImprove', model) };
}
