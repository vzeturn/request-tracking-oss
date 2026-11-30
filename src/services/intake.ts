import { anthropicIntake, type IntakeAssistant, type IntakeDraftData, type IntakeMessage } from '../ai/intake';
import { AppError, forbidden, invalid, nowIso } from '../env';
import { validateRequestInput } from '../shared';
import { listProjects } from './admin';
import { dailyBudget, recordUsage } from './aiusage';
import type { Ctx } from './context';

const MAX_MESSAGES = 30;
const MAX_CHARS = 4000;
const DEFAULT_DAILY_TURNS = 60;

export interface IntakeReply {
  reply: string;
  draft: IntakeDraftData;
  ready: boolean;
  /** Field errors the draft would still hit when sent (Vietnamese, keyed by field); empty when it is valid. */
  gaps: Record<string, string>;
}

function parseMessages(raw: unknown): IntakeMessage[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) throw invalid('Cuộc trò chuyện không hợp lệ.');
  const messages: IntakeMessage[] = [];
  for (const item of raw) {
    const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const text = typeof row.text === 'string' ? row.text.trim() : '';
    if ((row.role !== 'user' && row.role !== 'assistant') || !text) throw invalid('Cuộc trò chuyện không hợp lệ.');
    messages.push({ role: row.role, text: text.slice(0, MAX_CHARS) });
  }
  if (messages[0]!.role !== 'user' || messages[messages.length - 1]!.role !== 'user') {
    throw invalid('Cuộc trò chuyện phải bắt đầu và kết thúc bằng lời của người dùng.');
  }
  return messages;
}

/**
 * One turn of the intake conversation: the browser sends everything said so far, the assistant answers with a
 * short reply (usually a question) and the full draft it understands. Nothing is stored except the turn's cost.
 */
export async function intakeTurn(ctx: Ctx, raw: unknown, assistant: IntakeAssistant | null = anthropicIntake(ctx.env)): Promise<IntakeReply> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'partner') throw forbidden();
  if (!assistant) throw new AppError(503, 'AI_OFF', 'Trợ lý AI chưa được bật. Bạn vẫn tạo yêu cầu bằng biểu mẫu như bình thường.');
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const messages = parseMessages(body.messages);

  const limit = Number(ctx.env.INTAKE_DAILY_TURNS) > 0 ? Number(ctx.env.INTAKE_DAILY_TURNS) : DEFAULT_DAILY_TURNS;
  const day = nowIso().slice(0, 10);
  const used = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM intake_turns WHERE actor = ? AND created_at >= ?')
    .bind(ctx.actor.id, day).first<{ n: number }>();
  if ((used?.n ?? 0) >= limit) throw new AppError(429, 'INTAKE_LIMIT', 'Hôm nay bạn đã dùng hết lượt trò chuyện với trợ lý. Hãy hoàn tất bằng biểu mẫu hoặc thử lại vào ngày mai.');

  if (!(await dailyBudget(ctx.env, 'intake', Date.now())).ok) throw new AppError(503, 'AI_BUDGET', 'Trợ lý AI đã dùng hết hạn mức hôm nay. Bạn vẫn tạo yêu cầu bằng biểu mẫu như bình thường.');
  const projects = (await listProjects(ctx)).map((p) => ({ id: p.id, name: p.name, description: p.description ?? '' }));
  const outcome = await assistant(projects, messages);
  await ctx.env.DB.prepare(
    'INSERT INTO intake_turns (actor, model, input_tokens, output_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(ctx.actor.id, outcome.model, outcome.inputTokens, outcome.outputTokens, outcome.costUsd, nowIso()).run();

  if (outcome.usage) await recordUsage(ctx.env, 'intake', outcome.usage);

  const draft = outcome.turn.draft;
  // A project id the model made up must not reach the form.
  if (!projects.some((p) => p.id === draft.project_id)) draft.project_id = '';
  const { errors } = validateRequestInput({ ...draft, severity: draft.severity ?? '', type: draft.type ?? '' });
  return { reply: outcome.turn.reply, draft, ready: outcome.turn.ready && Object.keys(errors).length === 0, gaps: errors };
}
