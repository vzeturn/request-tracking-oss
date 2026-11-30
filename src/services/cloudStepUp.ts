import { AppError, invalid, type Env } from '../env';
import { requestCode } from '../shared';
import type { Ctx } from './context';
import { openToken, sealToken } from './opsVault';
import { HUB_OWNER_ACTOR_NAMES } from './needsInfoSweep';
import { setWaiting } from './workflow';
import { stepUpPreapproved } from './devPhase';

/**
 * Step-up for cloud sessions (RT-0514, closes R1/R4 of docs/AI_GOVERNANCE.md). A cloud pass reads only its own
 * project's kit, and the calls that widen or keep access run only after the owner confirms them with one tap:
 * - set_approval_policy that changes something (reading it is free);
 * - set_cloud_kit, always;
 * - handover_project that touches the console channel (mcp_url, mcp_token, tool lists, runbook); a brief-only handover
 *   (summary, changes) is the same as update_project_knowledge and stays free;
 * - request_capability, always: the hub and the iMac fill a missing key by copying it from another project's kit.
 * The asked call is stored sealed, the request waits on the owner with "Cho phép #id" / "Từ chối #id", and after the tap
 * the session runs exactly that call once with run_step_up. A prompt-injected session therefore cannot reach another
 * project's keys, the auto-approval policy or the ops agent's console without the owner seeing the exact call.
 */

export const STEP_UP_TTL_MS = 72 * 3600_000;
const CHANNEL_FIELDS = ['mcp_url', 'mcp_token', 'read_tools', 'write_tools', 'blocked_tools', 'runbook'] as const;
const LABELS: Record<string, string> = {
  set_approval_policy: 'đổi chính sách tự duyệt',
  set_upgrade_policy: 'đổi chính sách tự duyệt nâng cấp',
  set_cloud_kit: 'ghi kit khoá',
  handover_project: 'bàn giao kênh vận hành',
  request_capability: 'xin cấp khoá/tệp khoá',
};

type Args = Record<string, unknown>;
interface StepUpRow {
  id: number; request_id: number; tool: string; project_id: string; args_cipher: string; summary: string;
  status: 'pending' | 'used' | 'denied'; created_at: string;
}

const given = (args: Args, key: string): boolean => args[key] !== undefined && args[key] !== null;

/** Whether this call from a cloud pass needs the owner's one-tap confirmation first. */
export function needsStepUp(tool: string, args: Args): boolean {
  switch (tool) {
    case 'set_cloud_kit':
    case 'request_capability':
      return true;
    case 'set_upgrade_policy': // a cloud session must not widen its own self-approval cap (ADR 0122)
    case 'set_approval_policy':
      return Object.keys(args).some((key) => key !== 'project_id' && given(args, key));
    case 'handover_project':
      return CHANNEL_FIELDS.some((key) => given(args, key));
    default:
      return false;
  }
}

/** Stable JSON (sorted keys), so a retried call with the same arguments maps to the same row. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Args).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Args)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const aad = (requestId: number): string => `cloud-stepup:${requestId}`;
const names = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const hostOf = (url: unknown): string => {
  try {
    return new URL(String(url)).host;
  } catch {
    return String(url).slice(0, 60);
  }
};

/** What the owner sees: the tool, the project and the names or fields it touches, never a key value. */
export function describeCall(tool: string, projectId: string, args: Args): string {
  const where = projectId ? ` dự án ${projectId}` : '';
  switch (tool) {
    case 'set_cloud_kit': {
      const secrets = Object.keys((args.secrets ?? {}) as Args).sort();
      const removed = names(args.remove);
      const mode = args.merge === true || removed.length > 0 ? 'thêm/thay' : 'thay toàn bộ kit bằng';
      return `ghi kit khoá${where}: ${mode} ${secrets.join(', ') || '(trống)'}${removed.length ? `; xoá ${removed.join(', ')}` : ''}`;
    }
    case 'set_approval_policy': {
      const { project_id: _project, ...fields } = args;
      return `đổi chính sách tự duyệt${where}: ${canonical(fields)}`;
    }
    case 'handover_project': {
      const parts = CHANNEL_FIELDS.filter((key) => given(args, key)).map((key) => {
        if (key === 'mcp_url') return `mcp_url=${hostOf(args.mcp_url)}`;
        if (key === 'mcp_token') return 'mcp_token mới';
        if (key === 'runbook') return 'runbook mới';
        return `${key}=[${names(args[key]).join(', ')}]`;
      });
      return `bàn giao kênh vận hành${where}: ${parts.join('; ')}`;
    }
    case 'request_capability': {
      const items = Array.isArray(args.items) ? (args.items as Args[]).map((item) => String(item?.name ?? '')).filter(Boolean) : [];
      return `xin cấp cho ${String(args.id ?? '')}${where}: ${items.join(', ') || '(trống)'} (hub có thể chép từ kit dự án khác)`;
    }
    default:
      return `${tool}${where}`;
  }
}

export const allowOption = (row: Pick<StepUpRow, 'id' | 'tool' | 'project_id'>): string =>
  `Cho phép #${row.id}: ${LABELS[row.tool] ?? row.tool}${row.project_id ? ` (${row.project_id})` : ''}`.slice(0, 80);
export const denyOption = (row: Pick<StepUpRow, 'id'>): string => `Từ chối #${row.id}`;

async function projectOfCall(env: Env, tool: string, requestId: number, args: Args): Promise<string> {
  if (typeof args.project_id === 'string' && args.project_id) return args.project_id;
  const target = tool === 'request_capability' ? Number(String(args.id ?? '').replace(/\D/g, '')) || requestId : requestId;
  const row = await env.DB.prepare('SELECT project_id FROM requests WHERE id = ?').bind(target).first<{ project_id: string }>();
  return row?.project_id ?? '';
}

async function logEvent(env: Env, requestId: number, kind: string, detail: string): Promise<void> {
  await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI (cloud)', 'agent', ?, ?, ?)")
    .bind(requestId, kind, detail, new Date().toISOString()).run();
}

/**
 * The one-tap answers for a new step-up. When others on the same request still wait, the owner also gets one tap that
 * confirms (or refuses) all of them, since this question replaces the earlier one's buttons (RT-0666).
 */
async function stepUpOptions(env: Env, row: Pick<StepUpRow, 'id' | 'tool' | 'project_id' | 'request_id'>, since: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT id FROM cloud_stepups WHERE request_id = ? AND status = 'pending' AND created_at >= ? AND id <> ? ORDER BY id",
  ).bind(row.request_id, since, row.id).all<{ id: number }>();
  const options = [allowOption(row), denyOption(row)];
  const ids = [...(results ?? []).map((item) => item.id), row.id].map((id) => `#${id}`);
  const all = ids.length > 1 ? `${ids.slice(0, -1).join(', ')} và ${ids[ids.length - 1]}` : '';
  if (all && `Cho phép ${all}`.length <= 80) {
    options.splice(1, 0, `Cho phép ${all}`);
    options.push(`Từ chối ${all}`);
  }
  return options;
}

export interface StepUpAsked { step_up_id: number; status: 'pending'; summary: string; auto_allowed?: boolean }

/**
 * Stores the call sealed and parks the pass's request on the owner with two one-tap answers. A retry of the same call
 * while it is still pending reuses its row instead of asking twice.
 */
export async function askStepUp(ctx: Ctx, requestId: number, tool: string, args: Args, now = Date.now()): Promise<StepUpAsked> {
  const env = ctx.env;
  const hash = await sha256(`${tool}\n${canonical(args)}`);
  const since = new Date(now - STEP_UP_TTL_MS).toISOString();
  const open = await env.DB.prepare(
    "SELECT id, summary FROM cloud_stepups WHERE request_id = ? AND args_hash = ? AND status = 'pending' AND created_at >= ? ORDER BY id DESC LIMIT 1",
  ).bind(requestId, hash, since).first<{ id: number; summary: string }>();
  if (open) return { step_up_id: open.id, status: 'pending', summary: open.summary };
  const request = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(requestId).first<{ status: string }>();
  if (request?.status !== 'in_progress') {
    throw new AppError(409, 'WRONG_STATUS', `${requestCode(requestId)} is not in progress, so the owner cannot be asked to confirm ${tool} on it.`);
  }
  const projectId = await projectOfCall(env, tool, requestId, args);
  const summary = describeCall(tool, projectId, args).slice(0, 1500);
  const at = new Date(now).toISOString();
  const inserted = await env.DB.prepare(
    `INSERT INTO cloud_stepups (request_id, tool, project_id, args_hash, args_cipher, summary, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?) RETURNING id`,
  ).bind(requestId, tool, projectId, hash, await sealToken(env, aad(requestId), JSON.stringify(args)), summary, at).first<{ id: number }>();
  const id = Number(inserted?.id);
  const row = { id, tool, project_id: projectId, request_id: requestId };
  // Owner mode (RT-0712) or the development phase (RT-1065): the owner's tap is given in advance, so the session runs the call at once and nobody waits.
  if (await stepUpPreapproved(env, now)) {
    await logEvent(env, requestId, 'step_up_auto_allowed', `#${id} ${tool}: ${summary}`.slice(0, 1000));
    return { step_up_id: id, status: 'pending', summary, auto_allowed: true };
  }
  await setWaiting(ctx, requestId, {
    waiting_on: 'owner',
    note: `Phiên cloud xin xác nhận #${id}: ${summary}. Bấm "Cho phép #${id}" để hub chạy đúng lệnh này một lần, hoặc "Từ chối #${id}".`.slice(0, 2000),
    options: await stepUpOptions(env, row, since),
  });
  await logEvent(env, requestId, 'step_up_asked', `#${id} ${tool}: ${summary}`.slice(0, 1000));
  console.log(JSON.stringify({ event: 'cloud_step_up_asked', request_id: requestId, step_up_id: id, tool, project_id: projectId }));
  return { step_up_id: id, status: 'pending', summary };
}

/** "Cho phép #12", "Cho phép #22 và #12", "Từ chối #12, #13": an optional "Chọn: " (a tapped option), the verb, then
 * the id list, then nothing or a label after ":", "(" or a dash. Anything else is not an answer to a step-up. */
const ANSWER = /^(?:Chọn:\s*)?(Cho phép|Từ chối)\s+(#\d+(?:\s*(?:,|và|&|\+)\s*#\d+)*)\s*(?:$|[:(\-–—])/u;

/** The decision and the step-up ids in one owner comment, or null when it is not a step-up answer (RT-0666). */
export function parseStepUpAnswer(body: string): { decision: 'allow' | 'deny'; ids: number[] } | null {
  const match = ANSWER.exec(body.trim());
  if (!match) return null;
  const ids = [...match[2]!.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  return { decision: match[1] === 'Cho phép' ? 'allow' : 'deny', ids };
}

/**
 * The owner's latest answer on this step-up, read from comments on its own request since it was asked. Only a person
 * acting as the owner counts (web or Discord, never one of the hub's own owner-kind AI actors), and only an answer
 * that names this step-up's id: a tapped option, a combined "Cho phép #22 và #12", or the same typed by the owner.
 */
async function ownerAnswer(env: Env, row: StepUpRow): Promise<'allow' | 'deny' | null> {
  const hubNames = HUB_OWNER_ACTOR_NAMES.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT body FROM comments WHERE request_id = ? AND author_kind = 'owner' AND source IN ('web', 'discord')
       AND author NOT IN (${hubNames}) AND created_at >= ? AND (body LIKE 'Cho phép #%' OR body LIKE 'Từ chối #%' OR body LIKE 'Chọn: %')
     ORDER BY id DESC LIMIT 50`,
  ).bind(row.request_id, ...HUB_OWNER_ACTOR_NAMES, row.created_at).all<{ body: string }>();
  for (const { body } of results ?? []) {
    const answer = parseStepUpAnswer(body);
    if (answer?.ids.includes(row.id)) return answer.decision;
  }
  return null;
}

export interface StepUpRun { tool: string; args: Args }

/**
 * After the owner's tap: returns the sealed call to run, once. Refuses a call the owner has not confirmed yet, one they
 * refused, one already run and one older than STEP_UP_TTL_MS.
 */
export async function claimStepUp(ctx: Ctx, requestId: number, stepUpId: unknown, now = Date.now()): Promise<StepUpRun> {
  const env = ctx.env;
  const id = Number(stepUpId);
  if (!Number.isInteger(id) || id <= 0) throw invalid('step_up_id must be the number from the STEP_UP_REQUIRED answer.');
  const row = await env.DB.prepare('SELECT * FROM cloud_stepups WHERE id = ? AND request_id = ?').bind(id, requestId).first<StepUpRow>();
  if (!row) throw new AppError(404, 'NOT_FOUND', `Step-up #${id} does not belong to ${requestCode(requestId)}.`);
  if (row.status === 'used') throw new AppError(409, 'STEP_UP_USED', `Step-up #${id} has already run; ask again for a new call.`);
  if (row.status === 'denied') throw new AppError(403, 'STEP_UP_DENIED', `The owner refused step-up #${id}; do not retry it.`);
  if (Date.parse(row.created_at) < now - STEP_UP_TTL_MS) {
    throw new AppError(410, 'STEP_UP_EXPIRED', `Step-up #${id} is older than 72 hours; call the tool again to ask anew.`);
  }
  const answer = (await ownerAnswer(env, row)) ?? ((await stepUpPreapproved(env, now)) ? 'allow' : null);
  const at = new Date(now).toISOString();
  if (answer === null) {
    throw new AppError(409, 'STEP_UP_PENDING', `The owner has not confirmed step-up #${id} yet; end your turn, the request comes back after the tap.`);
  }
  if (answer === 'deny') {
    await env.DB.prepare("UPDATE cloud_stepups SET status = 'denied', decided_at = ? WHERE id = ? AND status = 'pending'").bind(at, id).run();
    await logEvent(env, requestId, 'step_up_denied', `#${id} ${row.tool}`);
    throw new AppError(403, 'STEP_UP_DENIED', `The owner refused step-up #${id}; do not retry it, find another way or deliver without it.`);
  }
  // Claim before running, so two concurrent calls cannot both run it.
  const claimed = await env.DB.prepare("UPDATE cloud_stepups SET status = 'used', decided_at = ? WHERE id = ? AND status = 'pending'")
    .bind(at, id).run();
  if (!claimed.meta.changes) throw new AppError(409, 'STEP_UP_USED', `Step-up #${id} has already run.`);
  await logEvent(env, requestId, 'step_up_used', `#${id} ${row.tool}: ${row.summary}`.slice(0, 1000));
  console.log(JSON.stringify({ event: 'cloud_step_up_used', request_id: requestId, step_up_id: id, tool: row.tool, project_id: row.project_id }));
  return { tool: row.tool, args: JSON.parse(await openToken(env, aad(requestId), row.args_cipher)) as Args };
}

/**
 * Owner mode (RT-0712): requests parked on the owner only for a step-up go on at once; their session runs the call with
 * run_step_up. Returns how many were released.
 */
export async function releaseStepUpWaits(ctx: Ctx, now = Date.now()): Promise<number> {
  if (!(await stepUpPreapproved(ctx.env, now))) return 0;
  const { results } = await ctx.env.DB.prepare(
    `SELECT r.id, MAX(s.id) AS step_up_id FROM requests r JOIN cloud_stepups s ON s.request_id = r.id AND s.status = 'pending'
      WHERE r.status = 'in_progress' AND r.waiting_on = 'owner' AND s.created_at >= ? GROUP BY r.id LIMIT 50`,
  ).bind(new Date(now - STEP_UP_TTL_MS).toISOString()).all<{ id: number; step_up_id: number }>();
  let released = 0;
  for (const row of results ?? []) {
    try {
      await setWaiting(ctx, row.id, {
        waiting_on: 'scheduled', resume_at: new Date(now + 90_000).toISOString(),
        note: `Chế độ chủ dự án: xác nhận step-up đã cho phép sẵn, gọi run_step_up {"step_up_id": ${row.step_up_id}} rồi làm tiếp.`,
      });
      await logEvent(ctx.env, row.id, 'step_up_auto_allowed', `#${row.step_up_id} (chế độ chủ dự án)`);
      released += 1;
    } catch (error) {
      console.warn(JSON.stringify({ event: 'step_up_release_failed', request_id: row.id, error: String(error) }));
    }
  }
  return released;
}
