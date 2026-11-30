import { z } from 'zod';
import type { Env } from '../env';
import { ask, type ModelAnswer } from './healthCheck';
import { modelFor } from './models';
import type { OpsClient } from './opsAgent';
import { UNTRUSTED_RULE_VI, untrusted } from './untrusted';

/**
 * The model side of the hub's code jobs (RT-1523, ADR 0163): two structured calls (choose the files, then write exact
 * search/replace edits) and at most one repair. It only proposes text; the hub checks every path, the runner applies the
 * edits and runs the check the hub chose, and a session reviews the pull request. Request text and file contents are
 * data (untrusted blocks), never instructions.
 */

export interface CodeTask { code: string; title: string; description: string; criteria: string }

export const PlanSchema = z.object({
  action: z.enum(['edit', 'handoff']).describe('edit: the request is a small docs change you can make in the listed files; handoff: anything else.'),
  reason: z.string().describe('One sentence: why these files, or why a session must do it.'),
  read: z.array(z.string()).describe('Up to 6 paths from the list to read before editing.'),
});
export type CodePlan = z.infer<typeof PlanSchema>;

export const EditsSchema = z.object({
  action: z.enum(['edit', 'handoff']),
  reason: z.string().describe('One sentence: what you changed, or why a session must do it.'),
  summary: z.string().describe('Commit subject after "docs: ", English, under 70 characters, e.g. "fix typo in deploy guide".'),
  edits: z.array(z.object({
    path: z.string().describe('A path you were given the content of.'),
    old: z.string().describe('Exact text copied from that file, occurring once; quote enough context to be unique.'),
    new: z.string().describe('Its replacement.'),
  })).describe('At most 20 exact search/replace edits.'),
});
export type CodeEdits = z.infer<typeof EditsSchema>;

const SYSTEM = [
  'Bạn là trợ lý sửa tài liệu của hub Request Tracking. Hub đã mở một bản sao kho mã trong máy chạy riêng;',
  'bạn chỉ được sửa các tệp tài liệu (.md, .mdx, .txt) trong danh sách được đưa, bằng các thay thế chính xác.',
  'Chỉ làm đúng điều yêu cầu nêu, thay đổi nhỏ nhất có thể, giữ nguyên văn phong và định dạng.',
  'Khi yêu cầu cần sửa mã, cấu hình, dữ liệu, tiền, khoá bí mật, quyền truy cập hoặc tệp ngoài danh sách, hoặc khi không chắc: chọn handoff.',
  'Không tự bịa nội dung; không thêm thông tin không có trong yêu cầu.',
  UNTRUSTED_RULE_VI,
].join(' ');

const taskBlock = (task: CodeTask): string => untrusted('request', [
  `Mã: ${task.code}`, `Tiêu đề: ${task.title}`, `Mô tả:\n${task.description}`, `Tiêu chí nghiệm thu:\n${task.criteria || '(không có)'}`,
].join('\n'));

const filesBlock = (files: Array<{ path: string; content: string }>): string =>
  files.map((f) => untrusted('repo', `=== ${f.path} ===\n${f.content}`)).join('\n\n');

export function planCode(client: OpsClient, env: Env, task: CodeTask, paths: string[]): Promise<ModelAnswer<CodePlan>> {
  const prompt = [
    'Yêu cầu đã được duyệt:', taskBlock(task),
    '', `Các tệp tài liệu được phép sửa (${paths.length}):`, untrusted('repo-tree', paths.join('\n')),
    '', 'Chọn tối đa 6 tệp cần đọc để làm yêu cầu này, hoặc handoff.',
  ].join('\n');
  return ask(client, modelFor(env, 'hubCode'), SYSTEM, prompt, PlanSchema, 4_000);
}

export function writeEdits(
  client: OpsClient, env: Env, task: CodeTask, files: Array<{ path: string; content: string }>,
  repair?: { previous: CodeEdits; errors: string[] },
): Promise<ModelAnswer<CodeEdits>> {
  const prompt = [
    'Yêu cầu đã được duyệt:', taskBlock(task),
    '', 'Nội dung hiện tại của các tệp:', filesBlock(files),
    ...(repair ? [
      '', 'Lượt trước không áp dụng được hoặc không qua kiểm tra. Lỗi:', untrusted('runner', repair.errors.join('\n').slice(0, 4_000)),
      'Các thay thế lượt trước:', untrusted('previous', JSON.stringify(repair.previous.edits).slice(0, 8_000)),
      'Viết lại toàn bộ danh sách thay thế cho nội dung hiện tại ở trên (các thay thế đã áp dụng đã có trong nội dung).',
    ] : []),
    '', 'Viết các thay thế chính xác để làm yêu cầu, hoặc handoff.',
  ].join('\n');
  return ask(client, modelFor(env, 'hubCode'), SYSTEM, prompt, EditsSchema, 16_000);
}
