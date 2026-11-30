import { z } from 'zod';
import { ask, type ModelAnswer } from './healthCheck';
import type { OpsClient } from './opsAgent';
import { UNTRUSTED_RULE, untrusted } from './untrusted';
import { DEAREST, PRICES } from './usage';

/**
 * Weekly goal planner (RT-0520, ADR 0100): one structured call per goal and ISO week. It reads the goal, its metric's
 * recent samples, the project's knowledge and the goal's open children, and proposes at most MAX_PROPOSALS requests,
 * each with the reason it should move the metric. Everything a person, a partner or a repository wrote reaches the model
 * inside untrusted() blocks; the answer is validated by PlanSchema and clipped again by the caller.
 */

export const MAX_PROPOSALS = 3;
export const PLAN_MAX_TOKENS = 3_000;
/** Upper bound of the prompt, in characters (each block is clipped below); a character is never less than a token. */
export const PLAN_PROMPT_MAX_CHARS = 16_000;
const KNOWLEDGE_MAX = 6_000;
const CHILDREN_MAX = 20;

export const ProposalSchema = z.object({
  title: z.string().describe('Tiêu đề yêu cầu, 5-150 ký tự, tiếng Việt.'),
  description: z.string().describe('Mô tả việc cần làm, đủ để một phiên AI làm được, tiếng Việt.'),
  reason: z.string().describe('Vì sao việc này đưa chỉ số về mục tiêu, một hai câu.'),
});
// No `.max()`: the structured-output API rejects `maxItems` (400), and a longer list must not make the whole answer
// unreadable either; the caller keeps the first MAX_PROPOSALS (RT-0520 production check).
export const PlanSchema = z.object({
  proposals: z.array(ProposalSchema).describe(`Tối đa ${MAX_PROPOSALS} đề xuất; rỗng khi không cần thêm việc.`),
});
export type Plan = z.infer<typeof PlanSchema>;

export interface PlanInput {
  goal: { title: string; metric_label: string; direction: 'up' | 'down'; target: number; deadline: string; baseline: number | null; last_value: number | null };
  project: { id: string; name: string; knowledge: string };
  samples: { day: string; value: number | null }[];
  open_children: string[];
}

const SYSTEM = [
  'Bạn là trợ lý lập kế hoạch của Request Tracking, hub điều phối yêu cầu cho các phiên AI làm việc trên nhiều dự án.',
  'Chủ dự án đặt một mục tiêu đo được (một chỉ số của một dự án, hướng tăng hoặc giảm, mục tiêu và hạn).',
  `Mỗi tuần bạn đề xuất tối đa ${MAX_PROPOSALS} yêu cầu cụ thể, nhỏ, làm được trong vài giờ, có khả năng cao nhất đưa chỉ số về mục tiêu.`,
  'Không đề xuất việc trùng với việc con đang mở; không đề xuất chi tiền mới, việc pháp lý, hay thao tác không đảo ngược trên dữ liệu khách.',
  'Nếu việc đang mở đã đủ hoặc không biết làm gì có ích, trả danh sách rỗng. Mỗi đề xuất có lý do ngắn. Trả lời bằng tiếng Việt.',
  UNTRUSTED_RULE,
].join(' ');

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function planPrompt(input: PlanInput): string {
  const g = input.goal;
  const prompt = [
    `Dự án: ${input.project.id}.`,
    'Tên mục tiêu (chủ dự án viết):', untrusted('goal_title', clip(g.title, 200)),
    `Chỉ số: ${g.metric_label}. Hướng tốt: ${g.direction === 'down' ? 'giảm' : 'tăng'}. Mục tiêu: ${g.target}. Hạn: ${g.deadline}.`,
    `Giá trị ban đầu: ${g.baseline ?? 'chưa đo'}. Giá trị gần nhất: ${g.last_value ?? 'chưa đo'}.`,
    `Mẫu đo hằng ngày gần đây (ngày: giá trị): ${input.samples.slice(-14).map((s) => `${s.day}: ${s.value ?? '—'}`).join('; ') || '(chưa có)'}.`,
    'Hiểu biết về dự án (tên và tóm tắt):', untrusted('project_knowledge', clip(`${input.project.name}\n${input.project.knowledge}`, KNOWLEDGE_MAX)),
    'Việc con đang mở của mục tiêu (tiêu đề):',
    untrusted('open_children', input.open_children.slice(0, CHILDREN_MAX).map((t) => `- ${clip(t, 150)}`).join('\n') || '(không có)'),
  ].join('\n');
  return clip(prompt, PLAN_PROMPT_MAX_CHARS);
}

/** The most one planning call can cost on `model`: the whole prompt and every output token at its prices. */
export function planCallMaxUsd(model: string): number {
  const [inPrice, outPrice] = PRICES[model] ?? DEAREST;
  const system = SYSTEM.length + 2_000; // the system text plus the JSON schema
  return ((PLAN_PROMPT_MAX_CHARS + system) * inPrice + PLAN_MAX_TOKENS * outPrice) / 1_000_000;
}

export function proposeRequests(client: OpsClient, model: string, input: PlanInput): Promise<ModelAnswer<Plan>> {
  return ask(client, model, SYSTEM, planPrompt(input), PlanSchema, PLAN_MAX_TOKENS);
}
