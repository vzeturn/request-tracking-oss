import type { MessageCreateParamsNonStreaming as BetaMessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { z } from 'zod';
import type { Env } from '../env';
import type { TriageImage } from './triager';
import { OPS_BETA, allowedToolNames, toolsetFor, type OpsClient, type OpsResponse, type ToolCall } from './opsAgent';
import { HubConsole } from './opsAgentLoop';
import { viaBinding, type OpsTransport } from '../services/opsTransport';
import type { ToolPolicy } from '../services/opsChannel';
import { jobRoute, modelFor, type JobRoute } from './models';
import { outputSchema } from './outputSchema';
import { usageOf, type UsageRecord } from './usage';
import { ACCEPT_COMMENTS_RULE, ACCEPT_FILES_RULE, ACCEPT_LESSONS_RULE, ACCEPT_REPO_CHANGES_RULE, ACCEPT_REPO_RULE, acceptProjectRule } from './acceptPrompt';
import { ACCEPT_FILE_TOOL, ACCEPT_READS_PER_CHECK, acceptFileTool, inputPrice, type FileRead } from '../services/acceptFiles';
import {
  ACCEPT_REPO_CHANGES_PER_CHECK, ACCEPT_REPO_CHANGES_TOOL, ACCEPT_REPO_READS_PER_CHECK, ACCEPT_REPO_TOOL, acceptRepoChangesTool, acceptRepoTool,
} from '../services/acceptRepoEvidence';
import { ACCEPT_COMMENTS_READS_PER_CHECK, ACCEPT_COMMENTS_TOOL, acceptCommentsTool } from '../services/acceptRequestComments';
import { ACCEPT_LESSONS_READS_PER_CHECK, ACCEPT_LESSONS_TOOL, acceptLessonsTool } from '../services/acceptLessons';
import { ACCEPT_PROJECT_READS_PER_CHECK, ACCEPT_PROJECT_TOOL, acceptProjectTool } from '../services/acceptProjectRead';

/**
 * AI acceptance check (ADR 0029): Claude reads a delivery against its acceptance criteria and, when the project handed
 * the hub its admin console, looks at the running product through the console's READ tools only.
 */

/** Model calls of one round; file reads (RT-0395) take a call each turn they are asked for. */
const MAX_CALLS = 6;
const SERVER = 'project_admin';

export const CRITERION_STATUS = ['met', 'not_met', 'needs_evidence', 'external'] as const;
export type CriterionStatus = (typeof CRITERION_STATUS)[number];
export const PROVIDERS = ['team', 'partner', 'owner'] as const;
export type Provider = (typeof PROVIDERS)[number];
export const VERDICTS = ['pass', 'missing_evidence', 'fail'] as const;
export type Verdict = (typeof VERDICTS)[number];

/** What the model must return. The overall verdict is not asked for: the code derives it from the rows. */
export const AcceptOutputSchema = z.object({
  criteria: z.array(z.object({
    criterion: z.string().describe('Một tiêu chí nghiệm thu, viết ngắn.'),
    status: z.enum(CRITERION_STATUS).describe(
      'met: có bằng chứng đạt; not_met: bằng chứng cho thấy chưa đạt; needs_evidence: chưa có bằng chứng nhưng nhóm làm, người gửi hoặc chủ dự án '
      + 'có thể đưa (ảnh, nhật ký, kết quả kiểm thử, kết quả công cụ); external: chỉ chứng minh được ngoài công cụ của bạn (thao tác trên máy khách hàng, kiểm tra tại chỗ).',
    ),
    evidence: z.string().describe('Bằng chứng cụ thể đã thấy (trong phần bàn giao, tệp, bình luận hoặc công cụ); để trống nếu chưa thấy gì.'),
    needed: z.string().describe('Khi chưa đạt: đúng một câu, cần bằng chứng gì để kết luận. Để trống khi met.'),
    provider: z.enum(PROVIDERS).describe('Ai đưa được bằng chứng còn thiếu: team = nhóm làm; partner = người gửi yêu cầu (ví dụ người ở tại chỗ); owner = chủ dự án. Khi met ghi team.'),
    clear: z.boolean().describe('false khi tiêu chí mơ hồ hoặc bạn không chắc kết luận; true khi kết luận rõ.'),
  })).describe('Mỗi tiêu chí nghiệm thu một dòng, xét độc lập; nếu yêu cầu không ghi tiêu chí, tự rút ra từ mô tả và kết quả mong đợi.'),
  missing_tools: z.array(z.string()).describe('Công cụ bảng quản trị cần có để kiểm tra được mà chưa có; rỗng nếu không cần.'),
  summary: z.string().describe('Một hai câu kết luận bằng tiếng Việt đơn giản.'),
});

export interface Criterion { criterion: string; status: CriterionStatus; evidence: string; needed: string; provider: Provider; clear: boolean }
export interface AcceptVerdict { criteria: Criterion[]; overall: Verdict; missing_tools: string[]; summary: string }

/** Lenient reader: also takes outputs of the first version (status unverifiable, overall/missing, no needed/provider). */
const StoredSchema = z.object({
  criteria: z.array(z.object({
    criterion: z.string(),
    status: z.enum([...CRITERION_STATUS, 'unverifiable']),
    evidence: z.string().optional().default(''),
    needed: z.string().optional(),
    provider: z.enum(PROVIDERS).optional(),
    clear: z.boolean().optional().default(true),
  })),
  missing: z.array(z.string()).optional(),
  missing_tools: z.array(z.string()).optional().default([]),
  summary: z.string().optional().default(''),
});

/** pass = every criterion met; fail = any not met; anything else (or no rows) = missing evidence. */
export function overallOf(criteria: Pick<Criterion, 'status'>[]): Verdict {
  if (criteria.some((c) => c.status === 'not_met')) return 'fail';
  if (criteria.length === 0 || criteria.some((c) => c.status !== 'met')) return 'missing_evidence';
  return 'pass';
}

/** Builds the verdict from a model or stored output; the overall verdict is always the code's own. Null when unreadable. */
export function toVerdict(value: unknown): AcceptVerdict | null {
  const parsed = StoredSchema.safeParse(value);
  if (!parsed.success) return null;
  const legacy = parsed.data.missing ?? [];
  const criteria: Criterion[] = parsed.data.criteria.map((c, i) => {
    const status: CriterionStatus = c.status === 'unverifiable' ? 'needs_evidence' : c.status;
    const needed = status === 'met' ? '' : (c.needed?.trim() || legacy[i]?.trim() || legacy[0]?.trim() || c.evidence.trim());
    return { criterion: c.criterion, status, evidence: c.evidence, needed, provider: c.provider ?? 'team', clear: c.clear };
  });
  return { criteria, overall: overallOf(criteria), missing_tools: parsed.data.missing_tools, summary: parsed.data.summary };
}

export interface AcceptTask {
  system: string;
  /** The request's stable part (title, description, criteria): sent first and cached across readings. */
  prefix?: string;
  prompt: string;
  /**
   * The project's console, read tools only; absent = the check reads the request alone. With a binding transport
   * (RT-0607) the hub lists and calls the read tools itself; otherwise the Messages API reaches `url` as before.
   */
  console?: {
    url: string; token: string; readTools: string[]; transport?: OpsTransport; policy?: ToolPolicy;
    /** Values left unmasked in the console's answers (RT-1621: the ship job's merge SHA); absent = everything masked. */
    publicValues?: readonly string[];
  };
  /** Pictures of the delivery (at most four, see triageImages.ts), sent as image blocks after the prompt. */
  images?: TriageImage[];
  /**
   * The hub's read-only `read_attachment` tool (RT-0395, services/acceptFiles.ts), bound to the request under check.
   * Absent = the tool is not offered (the injection suite and the golden set read the prompt alone).
   */
  readFile?: (attachmentId: string) => Promise<FileRead>;
  /** The hub's read-only `read_repo_evidence` tool (RT-1458): committed coverage evidence of the request's project. Absent = not offered. */
  readRepo?: (path: string) => Promise<FileRead>;
  /** The hub's read-only `read_repo_changes` tool (RT-1498): merged PRs, commits, deployments of the request's project. Absent = not offered. */
  readRepoChanges?: (input: Record<string, unknown>) => Promise<FileRead>;
  /** The hub's read-only `read_request_comments` tool (RT-1476): public comments of another request of the same organisation. Absent = not offered. */
  readComments?: (code: string) => Promise<FileRead>;
  /** The hub's read-only `read_project_lessons` tool (RT-1578): the lesson book of the request's project. Absent = not offered. */
  readLessons?: () => Promise<FileRead>;
  /**
   * The hub's read-only `read_project_tool` (RT-1485): one declared read tool of a project of the same organisation,
   * called through its ops channel. Absent = not offered (offered only when a criterion names such a tool).
   */
  readProject?: (input: Record<string, unknown>) => Promise<FileRead>;
  /** What the criteria named ("shop-api: tenant_domains; get_project_ops: shop-api"), added to the tool's rule. */
  projectHint?: string;
}

/**
 * The console policy of a check: the project's own policy made read-only (with full access every tool whose name reads,
 * RT-0859), or the declared read tools alone when the caller hands no policy (the golden set, the injection suite).
 */
export function checkPolicy(console: { readTools: string[]; policy?: ToolPolicy }): ToolPolicy {
  return console.policy
    ? { ...console.policy, read_only: true }
    : { read_tools: console.readTools, write_tools: [], blocked_tools: [], read_only: true };
}

export interface AcceptRun {
  verdict: AcceptVerdict | null;
  stop: string;
  model: string;
  calls: number;
  usage: UsageRecord[];
  costUsd: number;
  tools: ToolCall[];
  /** Which routed job this check was (ADR 0064), for recordUsage. */
  job: JobRoute;
  /** Files opened with read_attachment and the estimated share of the cost their content took (USD, RT-0395). */
  fileReads: number;
  fileReadUsd: number;
}

/**
 * Haiku reads a routine delivery well enough and costs a twentieth of Sonnet (ADR 0035); a delivery of a hard request
 * (`isHardRequest` in ./models) may be read on the strong tier (ADR 0064). ACCEPT_CHEAP_MODEL overrides the first (cheap) round, ACCEPT_MODEL the escalation round (ADR 0068).
 */
export const acceptModel = (env: Env, complex = false): string => modelFor(env, complex ? 'acceptCheck.complex' : 'acceptCheck.simple');

function readVerdict(content: OpsResponse['content']): AcceptVerdict | null {
  const last = [...content].reverse().find((b) => b.type === 'text' && typeof b.text === 'string');
  if (!last) return null;
  try {
    return toVerdict(JSON.parse(String(last.text)));
  } catch (error) {
    console.warn(JSON.stringify({ event: 'accept_verdict_unreadable', error: String(error) }));
    return null;
  }
}

const resultText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String(c.text) : '')).join('\n');
  return '';
};

/** Runs one read_attachment call of the model and logs it in the run's tool log (never the file's bytes). */
async function callFileTool(task: AcceptTask, block: OpsResponse['content'][number], run: AcceptRun): Promise<FileRead> {
  const { readRepo, readRepoChanges, readComments, readProject, readLessons } = task;
  const readFile = task.readFile ?? (async (): Promise<FileRead> => ({ content: [{ type: 'text', text: 'UNKNOWN_TOOL: read_attachment' }], isError: true, tokens: 0, summary: 'UNKNOWN_TOOL' }));
  const input = (block.input ?? {}) as Record<string, unknown>;
  let read: FileRead;
  if (block.name === ACCEPT_REPO_TOOL && readRepo) {
    const used = run.tools.filter((t) => t.name === ACCEPT_REPO_TOOL).length;
    if (used >= ACCEPT_REPO_READS_PER_CHECK) {
      const text = `LIMIT: đã đọc ${ACCEPT_REPO_READS_PER_CHECK} tệp kho mã trong lần kiểm tra này; kết luận với những gì đã thấy.`;
      read = { content: [{ type: 'text', text }], isError: true, tokens: 0, summary: text };
    } else {
      try {
        read = await readRepo(String(input.path ?? ''));
      } catch (error) {
        console.error(JSON.stringify({ event: 'accept_repo_tool_failed', path: String(input.path ?? '').slice(0, 200), error: String(error) }));
        read = { content: [{ type: 'text', text: 'INTERNAL: hub không đọc được kho mã lúc này.' }], isError: true, tokens: 0, summary: 'INTERNAL' };
      }
    }
  } else if (block.name === ACCEPT_REPO_CHANGES_TOOL && readRepoChanges) {
    const used = run.tools.filter((t) => t.name === ACCEPT_REPO_CHANGES_TOOL).length;
    if (used >= ACCEPT_REPO_CHANGES_PER_CHECK) {
      const text = `LIMIT: đã xem lịch sử kho mã ${ACCEPT_REPO_CHANGES_PER_CHECK} lần trong lần kiểm tra này; kết luận với những gì đã thấy.`;
      read = { content: [{ type: 'text', text }], isError: true, tokens: 0, summary: text };
    } else {
      try {
        read = await readRepoChanges(input);
      } catch (error) {
        console.error(JSON.stringify({ event: 'accept_repo_changes_tool_failed', kind: String(input.kind ?? '').slice(0, 20), error: String(error) }));
        read = { content: [{ type: 'text', text: 'INTERNAL: hub không đọc được lịch sử kho mã lúc này.' }], isError: true, tokens: 0, summary: 'INTERNAL' };
      }
    }
  } else if (block.name === ACCEPT_COMMENTS_TOOL && readComments) {
    const used = run.tools.filter((t) => t.name === ACCEPT_COMMENTS_TOOL).length;
    if (used >= ACCEPT_COMMENTS_READS_PER_CHECK) {
      const text = `LIMIT: đã đọc bình luận ${ACCEPT_COMMENTS_READS_PER_CHECK} lần trong lần kiểm tra này; kết luận với những gì đã thấy.`;
      read = { content: [{ type: 'text', text }], isError: true, tokens: 0, summary: text };
    } else {
      try {
        read = await readComments(String(input.code ?? ''));
      } catch (error) {
        console.error(JSON.stringify({ event: 'accept_comments_tool_failed', code: String(input.code ?? '').slice(0, 50), error: String(error) }));
        read = { content: [{ type: 'text', text: 'INTERNAL: hub không đọc được bình luận lúc này.' }], isError: true, tokens: 0, summary: 'INTERNAL' };
      }
    }
  } else if (block.name === ACCEPT_LESSONS_TOOL && readLessons) {
    const used = run.tools.filter((t) => t.name === ACCEPT_LESSONS_TOOL).length;
    if (used >= ACCEPT_LESSONS_READS_PER_CHECK) {
      const text = `LIMIT: đã đọc sổ bài học ${ACCEPT_LESSONS_READS_PER_CHECK} lần trong lần kiểm tra này; kết luận với những gì đã thấy.`;
      read = { content: [{ type: 'text', text }], isError: true, tokens: 0, summary: text };
    } else {
      try {
        read = await readLessons();
      } catch (error) {
        console.error(JSON.stringify({ event: 'accept_lessons_tool_failed', error: String(error) }));
        read = { content: [{ type: 'text', text: 'INTERNAL: hub không đọc được sổ bài học lúc này.' }], isError: true, tokens: 0, summary: 'INTERNAL' };
      }
    }
  } else if (block.name === ACCEPT_PROJECT_TOOL && readProject) {
    const used = run.tools.filter((t) => t.name === ACCEPT_PROJECT_TOOL).length;
    if (used >= ACCEPT_PROJECT_READS_PER_CHECK) {
      const text = `LIMIT: đã gọi công cụ dự án ${ACCEPT_PROJECT_READS_PER_CHECK} lần trong lần kiểm tra này; kết luận với những gì đã thấy.`;
      read = { content: [{ type: 'text', text }], isError: true, tokens: 0, summary: text };
    } else {
      try {
        read = await readProject(input);
      } catch (error) {
        console.error(JSON.stringify({ event: 'accept_project_tool_failed', project: String(input.project ?? '').slice(0, 64), tool: String(input.tool ?? '').slice(0, 128), error: String(error) }));
        read = { content: [{ type: 'text', text: 'INTERNAL: hub không gọi được công cụ dự án lúc này.' }], isError: true, tokens: 0, summary: 'INTERNAL' };
      }
    }
  } else if (block.name !== ACCEPT_FILE_TOOL) {
    read = { content: [{ type: 'text', text: `UNKNOWN_TOOL: ${String(block.name)}` }], isError: true, tokens: 0, summary: 'UNKNOWN_TOOL' };
  } else if (run.fileReads >= ACCEPT_READS_PER_CHECK) {
    const text = `LIMIT: đã mở ${ACCEPT_READS_PER_CHECK} tệp trong lần kiểm tra này; kết luận với những gì đã thấy.`;
    read = { content: [{ type: 'text', text }], isError: true, tokens: 0, summary: text };
  } else {
    run.fileReads += 1;
    try {
      read = await readFile(String(input.attachment_id ?? ''));
    } catch (error) {
      console.error(JSON.stringify({ event: 'accept_file_tool_failed', attachment: String(input.attachment_id ?? ''), error: String(error) }));
      read = { content: [{ type: 'text', text: 'INTERNAL: hub không mở được tệp này lúc này.' }], isError: true, tokens: 0, summary: 'INTERNAL' };
    }
  }
  run.tools.push({ name: String(block.name), input: JSON.stringify(input), result: read.summary, isError: read.isError, at: new Date().toISOString() });
  return read;
}

export async function runAcceptModel(client: OpsClient, model: string, task: AcceptTask, complex = false): Promise<AcceptRun> {
  const images = task.images ?? [];
  const cached = task.prefix ? [{ type: 'text' as const, text: task.prefix, cache_control: { type: 'ephemeral' as const } }] : [];
  const content = images.length || cached.length
    ? [
      ...cached,
      { type: 'text' as const, text: task.prompt },
      ...images.flatMap((image) => [
        { type: 'text' as const, text: `Ảnh đính kèm: ${image.name}` },
        { type: 'image' as const, source: { type: 'base64' as const, media_type: image.mediaType, data: image.data } },
      ]),
    ]
    : task.prompt;
  const messages: BetaMessageCreateParamsNonStreaming['messages'] = [{ role: 'user', content }];
  const job = jobRoute(complex ? 'acceptCheck.complex' : 'acceptCheck.simple', model);
  const run: AcceptRun = { verdict: null, stop: 'turn_cap', model, calls: 0, usage: [], costUsd: 0, tools: [], job, fileReads: 0, fileReadUsd: 0 };
  /** Estimated input tokens of the file contents now in the conversation: every later call sends them again. */
  let fileTokens = 0;
  const pending = new Map<string, { name: string; input: string }>();
  // The hub's file reader is a client tool listed beside the console's toolset (RT-0395): listing it is what enables it.
  const fileTools = [...(task.readFile ? [acceptFileTool] : []), ...(task.readRepo ? [acceptRepoTool] : []),
    ...(task.readRepoChanges ? [acceptRepoChangesTool] : []), ...(task.readComments ? [acceptCommentsTool] : []),
    ...(task.readLessons ? [acceptLessonsTool] : []), ...(task.readProject ? [acceptProjectTool] : [])];
  // The rule about the tool is in the prompt only when the tool is (the golden set and injection suite run without it).
  const system = [task.system, task.readFile ? ACCEPT_FILES_RULE : '', task.readRepo ? ACCEPT_REPO_RULE : '',
    task.readRepoChanges ? ACCEPT_REPO_CHANGES_RULE : '', task.readComments ? ACCEPT_COMMENTS_RULE : '', task.readLessons ? ACCEPT_LESSONS_RULE : '',
    task.readProject ? acceptProjectRule(task.projectHint) : ''].filter(Boolean).join('\n');
  // Through a binding the console's read tools are client tools run here; the file tool keeps its name (RT-0607).
  const hub = task.console && viaBinding(task.console.transport)
    ? await HubConsole.open(task.console.url, task.console.token, task.console.transport,
      allowedToolNames(checkPolicy(task.console)), [ACCEPT_FILE_TOOL, ACCEPT_REPO_TOOL, ACCEPT_REPO_CHANGES_TOOL, ACCEPT_COMMENTS_TOOL, ACCEPT_LESSONS_TOOL, ACCEPT_PROJECT_TOOL],
      [], task.console.publicValues ?? [])
    : null;
  const hubTools = [...(hub?.tools ?? []), ...fileTools];
  const consoleParams: Partial<BetaMessageCreateParamsNonStreaming> = hub
    ? (hubTools.length ? { tools: hubTools } : {})
    : task.console
    ? {
      betas: [OPS_BETA],
      mcp_servers: [{ type: 'url', url: task.console.url, name: SERVER, authorization_token: task.console.token }],
      // Read tools only: a check never changes the product it checks.
      tools: [...(toolsetFor(checkPolicy(task.console)) ?? []), ...fileTools],
    }
    : fileTools.length ? { tools: fileTools } : {};
  while (run.calls < MAX_CALLS) {
    const response = await client.beta.messages.create({
      model,
      max_tokens: 8_000,
      thinking: { type: 'adaptive' },
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages,
      ...consoleParams,
      // The last call must answer: no more tool calls then.
      ...(consoleParams.tools && run.calls === MAX_CALLS - 1 ? { tool_choice: { type: 'none' as const } } : {}),
      output_config: { format: { type: 'json_schema', schema: outputSchema(AcceptOutputSchema) } },
    });
    run.calls += 1;
    const usage = usageOf(model, response.usage);
    run.usage.push(usage);
    run.costUsd += usage.costUsd;
    // The file content this call carried, priced as fresh input and never more than the call itself cost.
    run.fileReadUsd += Math.min(usage.costUsd, fileTokens * inputPrice(model));
    for (const block of response.content) {
      if (block.type === 'mcp_tool_use') pending.set(String(block.id), { name: String(block.name), input: JSON.stringify(block.input ?? {}) });
      if (block.type === 'mcp_tool_result') {
        const use = pending.get(String(block.tool_use_id));
        run.tools.push({
          name: use?.name ?? '?', input: use?.input ?? '', result: resultText(block.content), isError: block.is_error === true,
          at: new Date().toISOString(),
        });
      }
    }
    if (response.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: response.content as never });
      continue;
    }
    const hubReaders = Boolean(task.readFile || task.readRepo || task.readRepoChanges || task.readComments || task.readProject);
    if (response.stop_reason === 'tool_use' && (hubReaders || hub)) {
      messages.push({ role: 'assistant', content: response.content as never });
      const results = [];
      for (const block of response.content.filter((b) => b.type === 'tool_use')) {
        if (hubReaders && !hub?.has(String(block.name))) {
          const read = await callFileTool(task, block, run);
          fileTokens += read.tokens;
          results.push({ type: 'tool_result' as const, tool_use_id: String(block.id), content: read.content, is_error: read.isError });
          continue;
        }
        // A console call: HubConsole refuses any name that is not a listed read tool, and nothing reaches the console.
        const unknown = `UNKNOWN_TOOL: ${String(block.name)}`;
        const answer = hub ? await hub.call(String(block.name), block.input) : { text: unknown, framed: unknown, isError: true };
        run.tools.push({ name: String(block.name), input: JSON.stringify(block.input ?? {}), result: answer.text, isError: answer.isError, at: new Date().toISOString() });
        results.push({ type: 'tool_result' as const, tool_use_id: String(block.id), content: answer.framed, is_error: answer.isError });
      }
      messages.push({ role: 'user', content: results as never });
      continue;
    }
    run.stop = response.stop_reason ?? 'unknown';
    if (response.stop_reason === 'end_turn') run.verdict = readVerdict(response.content);
    return run;
  }
  return run;
}
