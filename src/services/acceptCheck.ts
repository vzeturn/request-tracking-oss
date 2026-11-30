import { AppError, forbidden, notFound, type Env } from '../env';
import { STATUS_LABELS, requestCode } from '../shared';
import { toVerdict, type AcceptRun, type AcceptVerdict } from '../ai/acceptCheck';
import { isHardRequest } from '../ai/models';
import { ACCEPT_SYSTEM, composeAcceptPrompt } from '../ai/acceptPrompt';
import type { OpsClient } from '../ai/opsAgent';
import { SENDBACK_EVENT, SENDBACK_OPTIONS, applyVerdict } from './acceptApply';
import { partnerAsk, routeOf, verdictTable } from './acceptVerdict';
import { dailyBudget } from './aiusage';
import { evidenceFingerprint } from './acceptFingerprint';
import { judge } from './acceptJudge';
import { ACCEPTOR, loopCap, loopSpent, raiseGap, systemCtx } from './aiLoop';
import type { Ctx } from './context';
import { buildOpsEvidence, evidenceName, redact, storeEvidence } from './evidence';
import { loadOpsChannel, type OpsChannel } from './opsChannel';
import { vaultReady } from './opsVault';
import { isFullAccess } from './fullAccess';
import { loadImages } from './triageImages';
import { readAcceptAttachment } from './acceptFiles';
import { readAcceptRepoChanges, readAcceptRepoEvidence } from './acceptRepoEvidence';
import { readAcceptLessons } from './acceptLessons';
import { readAcceptRequestComments } from './acceptRequestComments';
import { projectToolOffer, readAcceptProjectTool } from './acceptProjectRead';
import { addComment } from './workflow';
import { isOwnerMode } from './ownerMode';
import { tasksLine } from './openTasks';

/** The owner's one-tap answer "accept with the evidence at hand": that delivery is the owner's to accept, not checked again. */
const OWNER_ACCEPTS = `Chọn: ${SENDBACK_OPTIONS[0]}`;
/** The acceptance check sees every picture of a delivery (RT-0439): the MCP connector drops images from tool results. */
const ACCEPT_MAX_IMAGES = 12;

export { PASS_EVENT, SENDBACK_EVENT } from './acceptApply';

/**
 * AI acceptance check (ADR 0029): each new delivery is read against its acceptance criteria, with the project's
 * console (read tools only) when it has one. The per-criterion table is posted for the requester and kept as an
 * evidence file. A pass closes an owner's own request at once and shortens a partner's waiting time; a delivery that
 * misses evidence goes to whoever can provide it (acceptApply.ts). The owner can re-run one request on demand.
 */

const STUCK_MS = 15 * 60_000;
/** Only deliveries this recent are checked: switching the check on does not sweep the whole history. */
const FRESH_MS = 7 * 86_400_000;

type Row = Record<string, unknown>;

const clip = (value: unknown, max: number): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

async function buildPrompt(env: Env, request: Row): Promise<{ prefix: string; prompt: string }> {
  const [comments, files] = await Promise.all([
    env.DB.prepare('SELECT author_kind, body FROM comments WHERE request_id = ? AND internal = 0 ORDER BY id DESC LIMIT 8')
      .bind(request.id).all<Row>(),
    env.DB.prepare(
      `SELECT a.id, a.filename, a.content_type, a.size FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id
       WHERE a.request_id = ? AND a.draft = 0 AND COALESCE(c.internal, 0) = 0 ORDER BY a.created_at`,
    ).bind(request.id).all<Row>(),
  ]);
  const scope = await env.DB.prepare(
    "SELECT compliance, compliance_note FROM triage WHERE request_id = ? AND state = 'ok' ORDER BY id DESC LIMIT 1",
  ).bind(request.id).first<Row>();
  // The check offers read_attachment, so the attachment list names each file's id (RT-0395).
  return composeAcceptPrompt({ request, comments: comments.results, files: files.results, scope, fileIds: true });
}

interface Finished {
  firstModel?: string; escalation?: string; evidenceHash?: string; verdict?: AcceptVerdict | null; reusedFrom?: number;
}

async function finish(env: Env, checkId: number | null, state: string, run: AcceptRun | null, summary = '', extra: Finished = {}): Promise<void> {
  if (checkId === null) return;
  await env.DB.prepare(
    `UPDATE accept_checks SET state = ?, model = ?, cost_usd = ?, summary = ?, missing_tools = ?, finished_at = ?,
       first_model = ?, escalation = ?, evidence_hash = ?, verdict_json = ?, reused_from = ?, file_reads = ?, file_read_usd = ? WHERE id = ?`,
  ).bind(state, run?.model ?? '', run?.costUsd ?? 0, summary.slice(0, 1000),
    JSON.stringify(((extra.verdict ?? run?.verdict)?.missing_tools ?? []).slice(0, 20)), new Date().toISOString(),
    extra.firstModel ?? '', extra.escalation ?? '', extra.evidenceHash ?? '', extra.verdict ? JSON.stringify(extra.verdict) : null,
    extra.reusedFrom ?? null, run?.fileReads ?? 0, run?.fileReadUsd ?? 0, checkId).run();
}

/** The latest finished check of this request that read the same evidence and kept its verdict (ADR 0068). */
async function earlierCheck(env: Env, requestId: number, hash: string, checkId: number): Promise<{ id: number; at: string; verdict: AcceptVerdict } | null> {
  const row = await env.DB.prepare(
    `SELECT id, created_at, verdict_json FROM accept_checks
     WHERE request_id = ? AND evidence_hash = ? AND state IN ('pass', 'missing_evidence', 'fail') AND verdict_json IS NOT NULL AND id <> ?
     ORDER BY id DESC LIMIT 1`,
  ).bind(requestId, hash, checkId).first<{ id: number; created_at: string; verdict_json: string }>();
  if (!row) return null;
  let verdict: AcceptVerdict | null = null;
  try {
    verdict = toVerdict(JSON.parse(row.verdict_json));
  } catch (error) {
    console.warn(JSON.stringify({ event: 'accept_reuse_unreadable', request: requestId, check: row.id, error: String(error) }));
  }
  return verdict ? { id: row.id, at: row.created_at, verdict } : null;
}

/**
 * Records the check of this delivery. The cron claims a delivery once; an owner re-run of an already checked delivery
 * gets its own row (key suffixed with the time) so the history keeps both and the cron still sees it as checked.
 */
async function claim(env: Env, request: Row, at: string, rerun: boolean): Promise<number | null> {
  const insert = (key: string) => env.DB.prepare(
    "INSERT INTO accept_checks (request_id, delivered_at, state, created_at) VALUES (?, ?, 'running', ?) ON CONFLICT (request_id, delivered_at) DO NOTHING",
  ).bind(request.id, key, at).run();
  let started = await insert(String(request.delivered_at));
  if (!started.meta.changes && rerun) started = await insert(`${String(request.delivered_at)}#recheck:${at}`);
  return started.meta.changes ? started.meta.last_row_id : null;
}

export interface AcceptCheckRun {
  request: number | null;
  state: string;
  action: string;
  skipped: '' | 'off' | 'no_key' | 'budget' | 'idle';
  /** The table that was posted (empty when nothing was posted). */
  table?: string;
  /** Set when no AI was called: the earlier check whose verdict was kept because the evidence did not change. */
  reused_from?: number;
}

export interface AcceptCheckOptions {
  /** Check this request now, whatever its age or earlier checks (owner re-run). */
  requestId?: number;
  /** Post the table as an internal comment and change nothing else; any status. */
  dry?: boolean;
  /** Owner re-run: call the AI even when nothing changed since the last finished check. */
  force?: boolean;
}

/** Cron: checks at most one fresh delivery. With `requestId`: that request, now. */
/** Whether the delivered request is hard (`isHardRequest`): its own fields, its latest pre-review, an investigation. */
async function isHard(env: Env, request: Row): Promise<boolean> {
  const [triage, investigation] = await Promise.all([
    env.DB.prepare("SELECT tier, compliance FROM triage WHERE request_id = ? AND state = 'ok' ORDER BY id DESC LIMIT 1")
      .bind(request.id).first<{ tier: string; compliance: string }>(),
    env.DB.prepare('SELECT 1 AS x FROM investigations WHERE request_id = ? LIMIT 1').bind(request.id).first(),
  ]);
  return isHardRequest({
    priority: String(request.priority ?? ''), type: String(request.type ?? ''), severity: String(request.severity ?? ''),
    tier: triage?.tier ?? '', compliance: triage?.compliance ?? '', investigation: Boolean(investigation),
  });
}

export async function runAcceptCheck(env: Env, now: number, client: OpsClient | null, options: AcceptCheckOptions = {}): Promise<AcceptCheckRun> {
  const at = new Date(now).toISOString();
  const dry = options.dry === true;
  const skip = (skipped: AcceptCheckRun['skipped'], extra: Record<string, unknown> = {}): AcceptCheckRun => {
    if (skipped !== 'idle') console.info(JSON.stringify({ event: 'accept_check_skipped', reason: skipped, ...extra }));
    return { request: null, state: '', action: '', skipped };
  };
  if (env.ACCEPT_CHECK_OFF === '1') return skip('off');
  await env.DB.prepare("UPDATE accept_checks SET state = 'failed', finished_at = ? WHERE state = 'running' AND created_at < ?")
    .bind(at, new Date(now - STUCK_MS).toISOString()).run();
  if (!client) return skip('no_key');
  const spent = await loopSpent(env, now);
  if (spent >= loopCap(env)) return skip('budget', { spent, cap: loopCap(env) });
  const today = await dailyBudget(env, 'accept', now);
  if (!today.ok) return skip('budget', { spent: today.spent, cap: today.limit });
  const request = options.requestId !== undefined
    ? await env.DB.prepare(`SELECT r.* FROM requests r WHERE r.id = ?${dry ? '' : " AND r.status = 'delivered' AND r.delivered_at IS NOT NULL"}`)
      .bind(options.requestId).first<Row>()
    : await env.DB.prepare(
      `SELECT r.* FROM requests r
       WHERE r.status = 'delivered' AND r.delivered_at IS NOT NULL AND r.delivered_at >= ? AND r.waiting_on <> 'owner'
         AND NOT EXISTS (SELECT 1 FROM accept_checks c WHERE c.request_id = r.id AND c.delivered_at = r.delivered_at)
         AND NOT EXISTS (SELECT 1 FROM comments k WHERE k.request_id = r.id AND k.author_kind = 'owner' AND k.body = ?
           AND k.created_at >= COALESCE((SELECT MAX(e.created_at) FROM events e WHERE e.request_id = r.id AND e.kind = ?), ''))
       ORDER BY r.delivered_at LIMIT 1`,
    ).bind(new Date(now - FRESH_MS).toISOString(), OWNER_ACCEPTS, SENDBACK_EVENT).first<Row>();
  if (!request) return skip('idle');
  const id = request.id as number;
  // A dry run leaves no trace but its internal comment (and its cost in ai_usage).
  const checkId = dry ? null : await claim(env, request, at, options.requestId !== undefined);
  if (!dry && checkId === null) return skip('idle');
  const pending: Promise<unknown>[] = [];
  let run: AcceptRun | null = null;
  try {
    const hash = dry ? '' : await evidenceFingerprint(env, request);
    const earlier = dry || checkId === null || options.force === true ? null : await earlierCheck(env, id, hash, checkId);
    if (earlier) {
      const route = routeOf(earlier.verdict);
      const table = verdictTable(earlier.verdict);
      const note = `_Giữ kết luận của lần kiểm tra trước (#${earlier.id}, ${earlier.at.slice(0, 10)}): bàn giao, tệp đính kèm và bình luận không đổi nên không gọi AI lại._\n\n${table}`;
      const action = await postAndApply(env, request, earlier.verdict, route, note, [], pending);
      await finish(env, checkId, earlier.verdict.overall, null, `Giữ kết luận cũ của lần kiểm tra #${earlier.id}: ${earlier.verdict.summary}`,
        { evidenceHash: hash, verdict: earlier.verdict, reusedFrom: earlier.id });
      await Promise.allSettled(pending);
      console.info(JSON.stringify({ event: 'accept_check_reused', request: id, from: earlier.id, verdict: earlier.verdict.overall, route, action }));
      return { request: id, state: earlier.verdict.overall, action, skipped: '', table, reused_from: earlier.id };
    }
    const channel: OpsChannel | null = vaultReady(env) ? await loadOpsChannel(env, String(request.project_id)) : null;
    const fullAccess = await isFullAccess(env);
    const { prefix, prompt } = await buildPrompt(env, request);
    // Offered only when a criterion names a project's read tool or get_project_ops (RT-1485).
    const projectOffer = await projectToolOffer(env, id);
    // Cheap model first; the strong one only for an ambiguous criterion, an unreadable answer or a hard request's pass (ADR 0068).
    const judged = await judge(env, client, {
      system: ACCEPT_SYSTEM, prefix, prompt,
      // The delivery's own pictures first (comments since the work started); same caps as the pre-review.
      images: (await loadImages(env, id, { since: String(request.started_at ?? request.delivered_at ?? ''), purpose: 'accept', max: ACCEPT_MAX_IMAGES })).images,
      // Only files of this request: the tool is bound to its id (RT-0395).
      readFile: (attachmentId) => readAcceptAttachment(env, id, attachmentId),
      // Committed coverage evidence of this request's project only, allowlisted paths, every read logged (RT-1458).
      readRepo: (path) => readAcceptRepoEvidence(env, id, path),
      // Merged PRs / commits / deployments of the same repository, same quota and log (RT-1498).
      readRepoChanges: (input) => readAcceptRepoChanges(env, id, input),
      // Public comments of another request of the same organisation, every attempt logged (RT-1476).
      readComments: (code) => readAcceptRequestComments(env, id, code),
      // The lesson book of this request's project, every attempt logged (RT-1578).
      readLessons: () => readAcceptLessons(env, id),
      // One declared read tool of a same-organisation project through its ops channel, every attempt logged (RT-1485).
      readProject: projectOffer ? (input) => readAcceptProjectTool(env, id, input) : undefined,
      projectHint: projectOffer?.hint,
      // Through the project's binding when it has one (RT-0607): the hub then runs the read tools itself.
      // With full access (RT-0859) every tool whose name reads, not only the declared read tools; never a write.
      console: channel && (fullAccess || channel.policy.read_tools.length)
        ? { url: channel.mcpUrl, token: channel.token, readTools: channel.policy.read_tools, transport: channel.transport,
          policy: { ...channel.policy, full_access: fullAccess } } : undefined,
    }, await isHard(env, request), now);
    run = judged.run;
    const models = { firstModel: judged.firstModel, escalation: judged.escalation };
    const verdict = run.verdict;
    if (!verdict) {
      // No verdict: the delivery simply waits for people as before; the run is recorded so it is not retried.
      await finish(env, checkId, 'failed', run, `stop ${run.stop}`, models);
      console.warn(JSON.stringify({ event: 'accept_check_no_verdict', request: id, stop: run.stop }));
      return { request: id, state: 'failed', action: '', skipped: '' };
    }
    const secrets = channel ? [channel.token] : [];
    const route = routeOf(verdict);
    const table = verdictTable(verdict);
    if (dry) {
      const ctx = systemCtx(env, ACCEPTOR, pending);
      const body = `_Chạy thử theo yêu cầu của chủ dự án: không đổi trạng thái._\n\n${table}\n\n${await tasksLine(env, id)}`;
      await addComment(ctx, id, { body: clip(redact(body, secrets), 4990), internal: true });
      await Promise.allSettled(pending);
      console.info(JSON.stringify({ event: 'accept_check_dry', request: id, verdict: verdict.overall, route, cost_usd: run.costUsd, ...models, model: run.model }));
      return { request: id, state: verdict.overall, action: 'dry_run', skipped: '', table };
    }
    const code = requestCode(id);
    const modelLine = judged.escalation
      ? `Mô hình: ${judged.firstModel} → ${run.model} (lên mô hình mạnh vì: ${judged.escalation})`
      : `Mô hình: ${judged.firstModel} (không cần lên mô hình mạnh)`;
    const evidence = await storeEvidence(
      env, id, evidenceName(code, 'ai-kiem-tra-nghiem-thu', at),
      redact(`${table}\n\n${modelLine}\n\n---\n\n${buildOpsEvidence({ code, at, model: run.model, tools: run.tools, verification: clip(request.verification, 5000), actions: [], heading: 'Nhật ký kiểm tra nghiệm thu', actor: 'trợ lý AI kiểm tra nghiệm thu' }, secrets)}`, secrets),
      ACCEPTOR.id, at,
    );
    const note = `${table}${evidence ? `\n\nBằng chứng lưu ở tệp đính kèm ${evidence.filename}.` : ''}`;
    const action = await postAndApply(env, request, verdict, route, note, secrets, pending);
    await finish(env, checkId, verdict.overall, run, verdict.summary, { ...models, evidenceHash: hash, verdict });
    await Promise.allSettled(pending);
    console.info(JSON.stringify({
      event: 'accept_check_done', request: id, verdict: verdict.overall, route, action, calls: run.calls, cost_usd: run.costUsd,
      file_reads: run.fileReads, file_read_usd: run.fileReadUsd,
      first_model: judged.firstModel, model: run.model, escalation: judged.escalation,
    }));
    return { request: id, state: verdict.overall, action, skipped: '', table };
  } catch (error) {
    console.error(JSON.stringify({ event: 'accept_check_failed', request: id, error: String(error), stack: error instanceof Error ? error.stack : undefined }));
    await finish(env, checkId, 'failed', run, String(error));
    await Promise.allSettled(pending);
    return { request: id, state: 'failed', action: '', skipped: '' };
  }
}

/** Posts the verdict for the requester (partner routes also get the ask), applies it and files tool gaps. Same for a fresh and a kept verdict. */
async function postAndApply(
  env: Env, request: Row, verdict: AcceptVerdict, route: ReturnType<typeof routeOf>, note: string, secrets: string[], pending: Promise<unknown>[],
): Promise<string> {
  const id = request.id as number;
  const ctx = systemCtx(env, ACCEPTOR, pending);
  const ask = route === 'partner' ? `\n\n${partnerAsk(verdict)}` : '';
  // RT-1525: the deterministic line "all tasks done" (or which are open, with the hand-over reason), read before accepting.
  const tasks = await tasksLine(env, id);
  await addComment(ctx, id, { body: clip(redact(`${note}\n\n${tasks}${ask}`, secrets), 4990) });
  const action = await applyVerdict(env, request, verdict, route, pending);
  if (verdict.overall !== 'pass' && verdict.missing_tools.length) {
    await raiseGap(env, { projectId: String(request.project_id), blockedId: id, blockedPriority: String(request.priority), missing: verdict.missing_tools, by: 'accept' })
      .catch((error: unknown) => console.error(JSON.stringify({ event: 'accept_gap_not_filed', request: id, error: String(error) })));
  }
  return action;
}

const SKIP_TEXT: Record<Exclude<AcceptCheckRun['skipped'], ''>, string> = {
  off: 'Kiểm tra nghiệm thu bằng AI đang tắt.',
  no_key: 'Chưa có khoá AI nên chưa kiểm tra được.',
  budget: 'Đã chạm trần chi phí AI của tháng cho kiểm tra nghiệm thu.',
  idle: 'Yêu cầu này vừa được kiểm tra, thử lại sau ít phút.',
};

/**
 * Owner only: re-checks one request now (POST /api/requests/:id/accept-check). A real run needs the request to be
 * delivered; `dry: true` works on any status and only posts the table as an internal comment.
 */
export async function recheckAcceptance(ctx: Ctx, id: number, input: { dry?: unknown; force?: unknown }, client: OpsClient | null): Promise<AcceptCheckRun> {
  // The owner always; the AI agent only while the project-owner mode (ai_owner_mode_until) is running (RT-1494).
  if (ctx.actor.kind !== 'owner' && !(ctx.actor.kind === 'agent' && (await isOwnerMode(ctx.env)))) throw forbidden();
  const dry = input.dry === true;
  const row = await ctx.env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(id).first<{ status: string }>();
  if (!row) throw notFound();
  if (!dry && row.status !== 'delivered') {
    throw new AppError(409, 'WRONG_STATUS', `Chỉ kiểm tra lại yêu cầu ở trạng thái "${STATUS_LABELS.delivered}". Trạng thái khác dùng chạy thử (dry).`);
  }
  const result = await runAcceptCheck(ctx.env, Date.now(), client, { requestId: id, dry, force: input.force === true });
  if (result.skipped) throw new AppError(409, 'ACCEPT_CHECK_SKIPPED', SKIP_TEXT[result.skipped]);
  if (result.state === 'failed') throw new AppError(502, 'ACCEPT_CHECK_FAILED', 'AI chưa trả về kết quả kiểm tra, thử lại sau.');
  return result;
}
