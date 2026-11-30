import { z } from 'zod';
import type { Env } from '../env';
import { ask, type ModelAnswer } from './healthCheck';
import { modelFor } from './models';
import type { OpsClient } from './opsAgent';
import type { CodeTask } from './codeAgent';
import { UNTRUSTED_RULE_VI, untrusted } from './untrusted';

/**
 * The model side of the hub's full code jobs (RT-1584, ADR 0165): a bounded loop of structured steps. Each step is one
 * action (list, read, search, edit, run, plan, finish, handoff); the hub vets and executes it on the runner and feeds the
 * result back. The model only proposes; paths, commands, budget and the test gate are checked by the hub
 * (src/services/hubCodeFull.ts). RT-1621: list/search with rg, line ranges, a slice plan for requests too big for one job.
 */

export const SliceSchema = z.object({
  goal: z.string().describe('What this slice changes, in one or two sentences; it must stand alone (tests pass, mergeable).'),
  files: z.array(z.string()).describe('Repo paths this slice will most likely touch (at most 20).'),
  test: z.string().describe('The test command that proves this slice, e.g. "pnpm vitest run test/x.test.ts".'),
});
export type Slice = z.infer<typeof SliceSchema>;

export const StepSchema = z.object({
  action: z.enum(['list', 'read', 'search', 'edit', 'run', 'plan', 'finish', 'handoff']),
  reason: z.string().describe('One sentence: why this step, or why a session must do it (handoff).'),
  missing: z.string().describe('handoff: exactly what is missing, by name: the source or reference file (path), the credential, or the session-only risk; otherwise "".'),
  paths: z.array(z.string()).describe('read: up to 6 repo paths to read; otherwise [].'),
  offset: z.number().int().describe('read: first line to return (1-based), 0 = from the start; otherwise 0.'),
  limit: z.number().int().describe('read: number of lines to return, 0 = the whole file; otherwise 0.'),
  dir: z.string().describe('list: directory to list ("" = repo root); otherwise "".'),
  glob: z.string().describe('list/search: file glob such as "*.cs" or "src/**/*.go", "" = all files; otherwise "".'),
  pattern: z.string().describe('search: a regular expression (ripgrep syntax, case-insensitive); otherwise "".'),
  edits: z.array(z.object({
    path: z.string(),
    old: z.string().describe('Exact text of an existing file, occurring once. Never empty.'),
    new: z.string(),
  })).describe('edit: at most 20 exact search/replace edits on files you have read; otherwise [].'),
  cmd: z.string().describe('run: one shell command (install, typecheck, test) from the repo root; otherwise "".'),
  slices: z.array(SliceSchema).describe('plan: 2-20 ordered slices when the request is too big for one job; otherwise [].'),
  summary: z.string().describe('finish: commit subject in English under 70 characters, e.g. "fix rounding of order totals".'),
  checks: z.array(z.string()).describe('finish: what you implemented from the documented behaviour but only a real store, device or person can confirm, one short Vietnamese line each (at most 8); otherwise [].'),
});
export type Step = z.infer<typeof StepSchema>;

/** The handoff line a risky-lane job (RT-1624) sees replaced by the lane's rules. */
const HANDOFF_RULE = 'Chọn handoff khi việc đụng tiền, xác thực/quyền, khoá bí mật, di trú dữ liệu, hạ tầng/triển khai hay tệp cấu hình CI: đó là rủi ro chỉ phiên dự án xử lý.';
/** RT-1621 (ADR 0173): what is and is not a reason to hand back, in every lane. */
const HANDOFF_LIMITS = [
  'Ngoài ra chỉ handoff khi thiếu thật mã nguồn hoặc tài liệu tham chiếu (đã list/search kỹ mà kho không có) hoặc cần một khoá hay thông tin đăng nhập; khi handoff phải ghi missing: đúng thứ còn thiếu (đường dẫn, tên tài liệu, tên khoá) hoặc rủi ro nào chỉ phiên xử lý. Hub từ chối handoff không có missing.',
  'Việc lớn hay nhiều phần không phải lý do handoff: chọn plan.',
  'Mục mà yêu cầu hay tài liệu ghi "chưa kiểm chứng", "cần kiểm trên cửa hàng thật" hay "cần xác nhận trên thiết bị": cứ làm theo hành vi đã ghi trong tài liệu, viết kiểm thử theo đó, và khi finish ghi vào checks từng điều cần người có cửa hàng hay thiết bị thật xác nhận; không handoff vì lý do này.',
].join(' ');

const SYSTEM_LINES = [
  'Bạn là kỹ sư AI của hub Request Tracking, làm việc trong một bản sao kho mã đặt trên máy chạy riêng (không có bí mật, không có quyền đẩy mã).',
  'Mỗi lượt bạn chọn đúng một hành động: list (liệt kê tệp dưới một thư mục, lọc bằng glob), search (tìm bằng ripgrep: biểu thức chính quy, không phân biệt hoa thường, lọc bằng glob, có số dòng),',
  'read (đọc tệp; offset/limit để đọc một đoạn dòng của tệp dài), edit (thay thế chính xác trên tệp đã đọc), run (chạy lệnh cài đặt/kiểm tra/kiểm thử), plan, finish hoặc handoff.',
  'Tìm không ra thì đổi cách: thử từ đồng nghĩa, tên kiểu PascalCase/camelCase/snake_case (C#, Go, TypeScript đặt tên khác nhau), một phần tên, glob theo đuôi tệp, hoặc list thư mục rồi read; đừng bỏ cuộc sau vài lần tìm.',
  'Làm đúng điều yêu cầu nêu, thay đổi nhỏ nhất đủ dùng, theo văn phong và quy ước của kho. Viết kiểm thử cho logic mới hoặc sửa lỗi.',
  'Yêu cầu quá lớn cho một lượt việc (nhiều phần độc lập, hơn khoảng 15 tệp, hoặc không thể xong trong số lượt còn lại): chọn plan sớm, trước khi sửa, chia 2-20 phần theo thứ tự; mỗi phần tự đứng được (kiểm thử đạt, merge được), ghi goal, files, test. Hub làm mỗi phần trong một lượt việc riêng.',
  'Trước khi finish phải chạy kiểm thử liên quan sau lần sửa cuối và đạt (exit 0); hub kiểm lại và từ chối finish nếu chưa.',
  HANDOFF_RULE,
  HANDOFF_LIMITS,
  'Không dùng mạng ngoài việc cài gói của kho; không in biến môi trường; không sửa tệp ngoài kho.',
  'Luôn trả đúng một đối tượng JSON theo schema, không viết gì ngoài JSON.',
  UNTRUSTED_RULE_VI,
];
const SYSTEM = SYSTEM_LINES.join(' ');

/** RT-1624: the system prompt of a step; a risky-lane job's rules (hubCodeRisky.ts RISKY_RULES_VI) replace the handoff line. */
export const systemFor = (rules?: string): string => (rules ? SYSTEM_LINES.map((l) => (l === HANDOFF_RULE ? rules : l)).join(' ') : SYSTEM);

export interface Turn { step: Step; result: string }

/** What the loop tells the model besides the request: steps left, a slice it must stay in, a nudge after a bad answer. */
export interface StepContext {
  steps: number;
  /** RT-1621: the plan and the slice this job works on; plan is then refused. */
  focus?: string;
  /** RT-1621: one short nudge after an answer the hub could not read (end_turn without JSON, cut off). */
  nudge?: string;
  /** RT-1624: the risky lane's rules for this job (money, migrations, review), in place of the plain handoff line. */
  rules?: string;
  /** RT-1621 (ADR 0173): a line for a new job of a request the router sized above one job (hubCodeHandoff.planHint). */
  hint?: string;
  /** RT-1626: the multi-repo workspace (hubCodeRepos.workspaceNote): where each secondary repo is mounted; '' for one repo. */
  workspace?: string;
}

/** Turns older than this keep only the start of their result, so a 60-step job does not resend every file it read. */
const FULL_TURNS = 10;
const OLD_RESULT_CHARS = 600;

const trim = (text: string, n: number): string => (text.length > n ? '…' + text.slice(-n) : text);

function shown(t: Turn, old: boolean): string {
  if (old) return t.result.length > OLD_RESULT_CHARS ? t.result.slice(0, OLD_RESULT_CHARS) + '\n… (đã rút gọn; đọc lại nếu cần)' : t.result;
  return t.step.action === 'read' ? t.result.slice(0, 60_000) : trim(t.result, 6_000);
}

/**
 * RT-1621: the turns as saved between cron ticks: older turns cut exactly as the prompt shows them (so a resumed job
 * sees the same prompt), and when the whole is still large the newest results cut too, to stay well under a D1 row.
 */
export function packTurns(turns: readonly Turn[], maxChars = 600_000): Turn[] {
  const firstFull = Math.max(0, turns.length - FULL_TURNS);
  let packed = turns.map((t, i) => (i < firstFull ? { step: t.step, result: shown(t, true) } : { step: t.step, result: t.result }));
  for (const cap of [20_000, 4_000, OLD_RESULT_CHARS]) {
    if (JSON.stringify(packed).length <= maxChars) break;
    packed = packed.map((t) => ({ step: t.step, result: t.result.length > cap ? t.result.slice(0, cap) + '\n… (đã rút gọn khi lưu giữa hai lượt cron)' : t.result }));
  }
  return packed;
}

function detail(step: Step): string {
  if (step.action === 'run') return `$ ${step.cmd}`;
  if (step.action === 'edit') return `edit ${step.edits.map((e) => e.path).join(', ')}`;
  if (step.action === 'search') return `search /${step.pattern}/${step.glob ? ' ' + step.glob : ''}`;
  if (step.action === 'list') return `list ${step.dir || '.'}${step.glob ? ' ' + step.glob : ''}`;
  if (step.action === 'read') return `read ${step.paths.join(', ')}${step.offset || step.limit ? ` (offset ${step.offset}, limit ${step.limit})` : ''}`;
  return '';
}

export function stepPrompt(task: CodeTask, tree: string[], turns: Turn[], ctx: StepContext): string {
  const firstFull = Math.max(0, turns.length - FULL_TURNS);
  const history = turns.map((t, i) => [
    `## Lượt ${i + 1}: ${t.step.action} — ${t.step.reason}`,
    detail(t.step),
    untrusted('runner', shown(t, i < firstFull)),
  ].filter(Boolean).join('\n')).join('\n\n');
  return [
    'Yêu cầu đã được duyệt:',
    untrusted('request', [`Mã: ${task.code}`, `Tiêu đề: ${task.title}`, `Mô tả:\n${task.description}`, `Tiêu chí nghiệm thu:\n${task.criteria || '(không có)'}`].join('\n')),
    ...(ctx.focus ? ['', ctx.focus] : []),
    ...(ctx.hint && !ctx.focus ? ['', ctx.hint] : []),
    ...(ctx.workspace ? ['', ctx.workspace] : []),
    '', `Cây tệp (${tree.length}${tree.length > 800 ? ', hiện 800 đầu; dùng list/search để xem thêm' : ''}):`, untrusted('repo-tree', tree.slice(0, 800).join('\n')),
    '', history ? 'Các lượt đã làm:\n' + history : 'Chưa có lượt nào.',
    '', `Còn ${ctx.steps} lượt. Chọn hành động tiếp theo.`,
    ...(ctx.nudge ? ['', ctx.nudge] : []),
  ].join('\n');
}

/** RT-1621: the one re-ask after an answer without a readable step. */
export function nudgeFor(stop: string): string {
  const cut = stop === 'max_tokens' ? ' Câu trả lời trước bị cắt vì quá dài: nghĩ ngắn hơn, mỗi lượt một bước nhỏ.' : '';
  return `Lưu ý: lượt trước không có bước đọc được (stop: ${stop}).${cut} Trả đúng một đối tượng JSON theo schema, không viết gì ngoài JSON. Nếu chưa rõ, chọn list, search hoặc read để tìm thêm; nếu việc cần phiên dự án, chọn handoff kèm lý do và missing.`;
}

export function nextStep(
  client: OpsClient, env: Env, task: CodeTask, tree: string[], turns: Turn[], ctx: StepContext,
): Promise<ModelAnswer<Step>> {
  return ask(client, modelFor(env, 'hubCode'), systemFor(ctx.rules), stepPrompt(task, tree, turns, ctx), StepSchema, 16_000);
}
