import { z } from 'zod';
import type { Env } from '../env';
import { PRIORITIES, REQUEST_TYPES, SEVERITIES } from '../shared';

export interface IntakeMessage { role: 'user' | 'assistant'; text: string }
export interface IntakeProject { id: string; name: string; description: string }

/** What the assistant understood so far. Empty string = not known yet. */
export const IntakeDraft = z.object({
  project_id: z.string().describe('id của dự án trong danh sách; chuỗi rỗng khi chưa rõ.'),
  type: z.enum(REQUEST_TYPES).nullable().describe('Loại yêu cầu; null khi chưa rõ.'),
  title: z.string().describe('Tiêu đề 5–150 ký tự, nêu rõ việc cần làm; rỗng khi chưa đủ để đặt.'),
  priority: z.enum(PRIORITIES).describe('Ưu tiên theo ảnh hưởng vận hành; mặc định normal.'),
  severity: z.enum(SEVERITIES).nullable().describe('Chỉ cho lỗi (bug): mức nghiêm trọng; null với loại khác.'),
  desired_date: z.string().describe('Ngày mong muốn dạng YYYY-MM-DD nếu người dùng nêu; rỗng nếu không.'),
  description: z.string().describe('Mô tả đầy đủ điều cần làm, viết lại cho rõ từ lời người dùng (≥ 20 ký tự khi đã đủ).'),
  business_reason: z.string(), current_behavior: z.string(), expected_behavior: z.string(),
  steps_to_reproduce: z.string(), acceptance_criteria: z.string(), location: z.string(),
  environment: z.string(), affected_scope: z.string(),
});
export type IntakeDraftData = z.infer<typeof IntakeDraft>;

const DEFAULT_MODEL = 'claude-sonnet-5-5';

export function intakeModel(env: Env): string {
  return env.INTAKE_MODEL || DEFAULT_MODEL;
}
