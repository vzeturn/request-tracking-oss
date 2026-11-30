import type { Actor, Env } from '../env';
import { PRIORITIES, TERMINAL_STATUSES, requestCode, type Priority } from '../shared';
import { budgetOff } from './aiusage';
import type { Ctx } from './context';
import { createRequest } from './requests';
import { markUnblocker } from './unblocker';

/**
 * Shared pieces of the hub's AI loop (ADR 0029): who acts, the monthly budget of the acceptance check and the
 * self-improvement loop, and how a proposed upgrade becomes a request that waits for the owner.
 */

/** Accepts or sends back deliveries. An 'owner' kind because only the owner side may accept or reopen. */
export const ACCEPTOR: Actor = { kind: 'owner', id: 'ai:acceptor', name: 'Trợ lý AI (nghiệm thu)', source: 'web' };
/** Files upgrade proposals; they always wait for the owner's approval. */
export const IMPROVER: Actor = { kind: 'agent', id: 'system:improver', name: 'Trợ lý AI (tự nâng cấp)', source: 'mcp' };

export const systemCtx = (env: Env, actor: Actor, pending?: Promise<unknown>[]): Ctx => ({
  env, actor, defer: (work) => { pending?.push(work); },
});

const DEFAULT_MONTHLY_USD = 10;
export const loopCap = (env: Env): number => (budgetOff(env)
  ? Number.POSITIVE_INFINITY
  : Number(env.ACCEPT_MONTHLY_USD) > 0 ? Number(env.ACCEPT_MONTHLY_USD) : DEFAULT_MONTHLY_USD);
const monthStart = (now: number): string => `${new Date(now).toISOString().slice(0, 7)}-01T00:00:00.000Z`;

/** What the acceptance check and the self-improvement loop spent this month (both counted against one cap). */
export async function loopSpent(env: Env, now: number): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM ai_usage WHERE kind IN ('accept', 'improve') AND created_at >= ?",
  ).bind(monthStart(now)).first<{ usd: number }>();
  return row?.usd ?? 0;
}

/** Lower case, no Vietnamese marks, words only: the key two titles are compared on. */
export function normaliseTitle(title: string): string {
  return title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Share of words two normalised titles have in common (Jaccard), 0–1. */
export function titleSimilarity(a: string, b: string): number {
  const left = new Set(normaliseTitle(a).split(' ').filter((w) => w.length > 1));
  const right = new Set(normaliseTitle(b).split(' ').filter((w) => w.length > 1));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

const SIMILAR = 0.6;

/** A request for access is worked before routine work: high at least, urgent when what it unblocks is urgent. */
export const grantPriority = (asked: Priority): Priority => (asked === 'urgent' ? 'urgent' : 'high');

export interface Proposal {
  project_id: string;
  title: string;
  description: string;
  business_reason: string;
  acceptance_criteria: string;
  /** What the owner must provide (key, environment, access); '' when nothing. */
  owner_provides: string;
  priority?: Priority;
  /** Extra markdown appended to the description (e.g. the weekly scorecard). */
  context?: string;
  /**
   * A request for access, a tool, a key or an environment the AI needs to work (ADR 0036). Filed with origin 'ai_grant'
   * at high priority or above; the pre-review approves it itself unless it is destructive. Default: when
   * owner_provides is set.
   */
  grant?: boolean;
  /**
   * The access is something only the iMac can give (RT-0427): the request is approved at once and marked "bắt buộc
   * iMac xử lý", so the hub and the cloud never take it and the iMac, with full authority, grants it and finishes.
   */
  imac?: boolean;
  /** Approve the grant at once (RT-0451), like an iMac-only one, without making it iMac-only. */
  approveNow?: boolean;
  /** It unblocks a parked request: mark it "Gỡ chặn" (RT-0561), also when an open duplicate absorbs it. */
  unblocker?: boolean;
  /**
   * A roadmap item the weekly run defined (RT-0556): filed with origin 'ai_roadmap'; with approveNow it is approved at
   * once (capped per week by the caller), otherwise it waits for the owner like any proposal.
   */
  roadmap?: boolean;
  /**
   * A capability upgrade the hub AI files to unblock work (ADR 0122): origin 'ai_upgrade', high priority or above; with
   * approveNow it is approved at once, otherwise it waits for the owner like any proposal.
   */
  upgrade?: boolean;
  /** Only the owner may approve it (RT-0581): the AI pre-review never approves it (CreateOptions.ownerHold). */
  ownerHold?: boolean;
  /** Replaces the closing line that says who filed the request and how it is approved. */
  footer?: string;
}

/** Closing line of a permission request the iMac handles (RT-0427). */
export const GRANT_FOOTER = '_Yêu cầu cấp quyền do trợ lý AI lập khi thiếu quyền: đã duyệt; iMac hoặc phiên cloud (cùng toàn quyền, RT-0451) cấp và triển khai, làm trọn theo best practice. Yêu cầu bị chặn tự chạy lại khi yêu cầu này xong._';
/** Closing line of a roadmap item the hub defined and approved itself (RT-0556). */
export const ROADMAP_FOOTER = '_Việc lộ trình do hub tự đề ra trong vòng tự nâng cấp hằng tuần (RT-0556): đã duyệt trong trần ngân sách AI; làm trọn theo best practice, cập nhật tiến độ trên trang Lộ trình._';
/** Closing line of a roadmap item that needs the owner (new spending, legal, irreversible customer-data work). */
export const ROADMAP_OWNER_FOOTER = '_Việc lộ trình do hub tự đề ra (RT-0556) nhưng cần chi tiền mới, pháp lý hoặc thao tác không đảo ngược trên dữ liệu khách: chờ chủ dự án duyệt._';
export const IMAC_FOOTER = '_Yêu cầu cấp quyền do trợ lý AI lập khi thiếu quyền: bắt buộc iMac xử lý; iMac toàn quyền duyệt, cấp và triển khai, làm trọn theo best practice. Yêu cầu bị chặn tự chạy lại khi yêu cầu này xong._';

export interface Filed { id: number | null; duplicateOf: number | null; reason: '' | 'duplicate' | 'unknown_project' | 'invalid' }

/** Why the hub marked a grant "Gỡ chặn" itself. */
const UNBLOCKER_WHY = 'Tự đánh dấu Gỡ chặn: yêu cầu cấp quyền/công cụ mà việc khác đang chờ (RT-0561)';

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** An open request of the same project with the same (or a very similar) title, or null. */
async function findDuplicate(env: Env, projectId: string, title: string): Promise<number | null> {
  const key = normaliseTitle(title);
  const { results } = await env.DB.prepare(
    `SELECT id, title, origin_key FROM requests WHERE project_id = ? AND status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(', ')})
     ORDER BY id DESC LIMIT 500`,
  ).bind(projectId, ...TERMINAL_STATUSES).all<{ id: number; title: string; origin_key: string }>();
  const hit = results.find((r) => r.origin_key === key || titleSimilarity(r.title, title) >= SIMILAR);
  return hit?.id ?? null;
}

/**
 * Files one proposal as a request in status `submitted`, unless an open request of that project already covers it:
 * origin 'ai_self' (never approved by the AI), or 'ai_grant' for a request for access (ADR 0036).
 */
export async function fileProposal(env: Env, proposal: Proposal): Promise<Filed> {
  const project = await env.DB.prepare('SELECT id FROM projects WHERE id = ? AND active = 1').bind(proposal.project_id).first();
  if (!project) return { id: null, duplicateOf: null, reason: 'unknown_project' };
  const title = clip(proposal.title.trim(), 150);
  const duplicateOf = await findDuplicate(env, proposal.project_id, title);
  if (duplicateOf !== null) {
    console.info(JSON.stringify({ event: 'ai_proposal_duplicate', project: proposal.project_id, duplicate_of: duplicateOf }));
    if (proposal.unblocker === true) await markUnblocker(systemCtx(env, IMPROVER), duplicateOf, UNBLOCKER_WHY);
    return { id: null, duplicateOf, reason: 'duplicate' };
  }
  const provides = proposal.owner_provides.trim();
  const imac = proposal.imac === true;
  const grant = imac || (proposal.grant ?? provides !== '');
  const description = [
    proposal.description.trim(),
    provides ? `**Chủ dự án cần cung cấp:** ${provides}` : '',
    proposal.context?.trim() ?? '',
    proposal.footer ?? (imac
      ? IMAC_FOOTER
      : proposal.approveNow === true
      ? GRANT_FOOTER
      : grant
      ? '_Yêu cầu cấp quyền do trợ lý AI của hệ thống lập: làm trước với ưu tiên cao, AI tự duyệt nếu không có thao tác nguy hiểm._'
      : '_Đề xuất do trợ lý AI của hệ thống tự lập; chờ chủ dự án duyệt, không bao giờ tự duyệt._'),
  ].filter(Boolean).join('\n\n');
  const asked = PRIORITIES.includes(proposal.priority as Priority) ? proposal.priority as Priority : 'normal';
  const pending: Promise<unknown>[] = [];
  let createdId: number;
  try {
    const created = await createRequest(systemCtx(env, IMPROVER, pending), {
      project_id: proposal.project_id, type: 'feature',
      priority: grant || proposal.upgrade === true ? grantPriority(asked) : asked,
      title, description: clip(description, 19_000),
      business_reason: clip(proposal.business_reason.trim(), 4900),
      acceptance_criteria: clip(proposal.acceptance_criteria.trim(), 4900),
    }, { origin: grant ? 'ai_grant' : proposal.upgrade === true ? 'ai_upgrade' : proposal.roadmap === true ? 'ai_roadmap' : 'ai_self', originKey: normaliseTitle(title), requiresImac: imac, approveNow: imac || proposal.approveNow === true, ownerHold: proposal.ownerHold === true });
    await Promise.allSettled(pending);
    createdId = created.id;
  } catch (error) {
    console.error(JSON.stringify({ event: 'ai_proposal_invalid', project: proposal.project_id, title, error: String(error) }));
    return { id: null, duplicateOf: null, reason: 'invalid' };
  }
  if (proposal.unblocker === true) await markUnblocker(systemCtx(env, IMPROVER), createdId, UNBLOCKER_WHY);
  return { id: createdId, duplicateOf: null, reason: '' };
}

export interface Gap {
  /** The project whose console lacks the tools: the one that must provide them. */
  projectId: string;
  blockedId: number;
  blockedPriority: string;
  /** Tools, keys, environments or access the AI needed, as the model named them. */
  missing: string[];
  /** Who was blocked: 'ops' (the ops agent) or 'accept' (the acceptance check). */
  by: 'ops' | 'accept';
}

/**
 * The immediate path: a capability gap that blocks a request right now becomes a permission request on the project
 * that manages the missing resource at once, with the blocked request's priority. Since RT-0427 it is marked "bắt
 * buộc iMac xử lý" and approved at once: the iMac (full authority, RT-0416) grants it and hands the resource over
 * (handover_project). Gaps of every priority are filed; an open request with the same title absorbs repeats.
 */
export async function raiseGap(env: Env, gap: Gap): Promise<Filed | null> {
  const missing = gap.missing.map((m) => m.trim()).filter(Boolean).slice(0, 10);
  if (missing.length === 0) return null;
  const code = requestCode(gap.blockedId);
  const who = gap.by === 'ops' ? 'trợ lý vận hành' : 'trợ lý kiểm tra nghiệm thu';
  const list = missing.map((m) => `- ${clip(m, 300)}`).join('\n');
  return fileProposal(env, {
    project_id: gap.projectId,
    priority: (PRIORITIES.includes(gap.blockedPriority as Priority) ? gap.blockedPriority : 'normal') as Priority,
    title: clip(`Cấp cho trợ lý AI: ${missing.join(', ')}`, 150),
    description: `Yêu cầu ${code} đang bị chặn: ${who} của hệ thống không làm tiếp được vì thiếu:\n${list}\n\nCần dự án này cung cấp đúng những thứ trên cho hệ thống, rồi bàn giao lại qua bước bàn giao dự án (cập nhật công cụ được phép, khoá hoặc môi trường) để trợ lý xử lý tiếp ${code}.`,
    business_reason: `Không có những thứ này, ${code} và các yêu cầu tương tự phải chờ người làm tay, chậm hơn và tốn công hơn.`,
    acceptance_criteria: `Trợ lý AI dùng được những thứ trên qua bảng quản trị của dự án.\n${code} được xử lý tiếp mà không còn bị chặn vì thiếu công cụ.`,
    owner_provides: `iMac hoặc phiên cloud tự duyệt và cấp: ${missing.join('; ')}; rồi bàn giao lại qua handover_project.`,
    grant: true,
    approveNow: true,
    unblocker: true,
  });
}
