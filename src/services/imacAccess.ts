import { forbidden, invalid } from '../env';
import { PRIORITIES, requestCode, type Priority } from '../shared';
import { fileProposal } from './aiLoop';
import { eventStmt, type Ctx } from './context';
import { notify } from './notify';
import { raiseBlockerSoon } from './blockerLane';
import { loadRow } from './requests';
import { supplyOrgWide } from './orgGrant';
import { accessAsk, parseOptionsInput, recommendedOf, tierOf } from './decisionAsk';
import { askOwner, hubDecides } from './decisions';
import { autonomyPause } from './autonomyPause';

/**
 * Missing permission → a grant request (RT-0427, ADR 0067; RT-0451: taken by the iMac or a cloud session, iMac-only only
 * when it needs the physical machine). A session (hub, cloud or a machine) that cannot go on
 * because it lacks a permission or access that is not a key in the kit (a role, an account, a console grant, a repo or
 * cloud permission, a physical-machine step) does not park its request on the owner: it files a permission request on
 * the project that manages the resource. That request is approved at once and marked "bắt buộc iMac xử lý": the hub's
 * ops agent and the cloud never take it, the iMac watcher takes it first with full authority (RT-0416) and finishes it.
 * The stuck request waits on the hub with the permission request as its blocker; when that one is delivered, the
 * blocker trigger (resumeHubWaits) makes the stuck request due again and a session continues it by itself.
 * Keys and key files still go through request_capability (ADR 0057).
 */

export const IMAC_WAIT_PREFIX = '[chờ iMac cấp quyền]';

export interface ImacAccessInput { missing?: unknown; why?: unknown; project_id?: unknown; physical?: unknown; options?: unknown }
/** How wide a decided grant is (RT-0864): set only by an answered decision card, never by a tool call's arguments. */
export type GrantScope = 'org' | 'project';
export interface ImacAccessResult { grant: string; created: boolean; parked: boolean; note: string }

const text = (value: unknown, max: number): string => String(value ?? '').trim().slice(0, max);

/**
 * Org-level grants (RT-0704): a permission is granted for the whole organisation, not per project. A grant request the
 * org already has (open: reuse it; delivered/accepted: already given) answers the same ask from a sibling project.
 */
export async function orgGrantFor(
  ctx: Ctx, projectId: string, missing: string[],
): Promise<{ id: number; open: boolean } | null> {
  const title = `Cấp cho trợ lý AI: ${missing.join(', ')}`;
  const row = await ctx.env.DB.prepare(
    `SELECT r.id, r.status FROM requests r JOIN projects p ON p.id = r.project_id
     WHERE r.origin = 'ai_grant' AND r.title = ? AND r.status IN ('approved', 'in_progress', 'delivered', 'accepted', 'done')
       AND p.org = (SELECT org FROM projects WHERE id = ?) ORDER BY r.id DESC LIMIT 1`,
  ).bind(title, projectId).first<{ id: number; status: string }>();
  return row ? { id: row.id, open: row.status === 'approved' || row.status === 'in_progress' } : null;
}

export async function requestImacAccess(
  ctx: Ctx, stuckId: number, raw: ImacAccessInput, decided?: GrantScope,
): Promise<ImacAccessResult> {
  if (ctx.actor.kind !== 'agent' && ctx.actor.kind !== 'owner') throw forbidden();
  const stuck = await loadRow(ctx, stuckId);
  const asked = (Array.isArray(raw.missing) ? raw.missing : [raw.missing]).map((m) => text(m, 300)).filter(Boolean).slice(0, 10);
  if (asked.length === 0) throw invalid('Nêu quyền còn thiếu.', { missing: 'Bắt buộc.' });
  const why = text(raw.why, 2000);
  if (!why) throw invalid('Nêu vì sao cần quyền này.', { why: 'Bắt buộc.' });
  const projectId = text(raw.project_id, 100) || String(stuck.project_id);
  const code = requestCode(stuckId);
  if (stuck.origin === 'ai_grant' && stuck.status === 'in_progress') return handToImac(ctx, stuckId, asked);
  const physical = raw.physical === true;
  // The hub's own root-equivalent reach first (RT-0704): keys it holds or can mint are granted org-wide at once.
  const own = physical ? { supplied: [], projects: [], left: asked } : await supplyOrgWide(ctx, stuckId, projectId, asked);
  if (own.left.length === 0) {
    return { grant: '', created: false, parked: false, note: `Hub đã tự cấp ở cấp tổ chức: ${own.supplied.join(', ')} (kit ${own.projects.join(', ')}). Làm tiếp ngay.` };
  }
  const missing = own.left;
  const existing = physical ? null : await orgGrantFor(ctx, projectId, missing);
  if (existing && !existing.open) {
    const done = requestCode(existing.id);
    return { grant: done, created: false, parked: false, note: `${done} đã cấp quyền này ở cấp tổ chức: dùng luôn, không cần xin lại cho dự án ${projectId}.` };
  }
  // One decision card per ask (RT-0864, ADR 0115): within the hub's autonomy it takes the recommended option at once;
  // outside it (money, law, customer data, passwords, secrets, or autonomy paused) the owner decides on the card.
  let scope: GrantScope = decided ?? 'org';
  if (!decided && !existing && stuck.status === 'in_progress') {
    const context = { missing, why, project_id: projectId, physical };
    const given = parseOptionsInput(raw.options);
    const draft = accessAsk({ requestId: stuckId, missing, why, projectId, ownerTier: false, options: given });
    const tier = tierOf(draft, `${missing.join('\n')}\n${why}`, (await autonomyPause(ctx.env)).paused);
    if (tier.tier === 'owner') {
      const ask = given ? draft : accessAsk({ requestId: stuckId, missing, why, projectId, ownerTier: true });
      const note = `Cần anh quyết định cấp quyền cho trợ lý AI: ${missing.join(', ')}. Vì sao: ${why}`.slice(0, 2000);
      await askOwner(ctx, stuckId, 'imac_access', ask, context, tier, note);
      return { grant: '', created: false, parked: true, note: `Chờ chủ dự án chọn trên thẻ quyết định (${tier.reason}). Lưu bàn giao rồi dừng.` };
    }
    const line = await hubDecides(ctx, stuckId, 'imac_access', draft, context, tier);
    const value = recommendedOf(draft).value;
    if (value === 'refuse') return { grant: '', created: false, parked: false, note: `${line} Làm phần còn lại, ghi rõ phần bỏ.` };
    scope = value === 'grant_project' ? 'project' : 'org';
  }
  const scopeText = scope === 'org'
    ? 'cả tổ chức của dự án (một lần cấp cho mọi dự án cùng tổ chức; được dùng khoá gốc hub-admin hoặc việc cloud để cấp)'
    : `chỉ dự án ${projectId} (chủ dự án chọn cấp hẹp)`;
  const filed = existing ? { id: null, duplicateOf: existing.id, reason: '' } : await fileProposal(ctx.env, {
    project_id: projectId,
    priority: (PRIORITIES as readonly string[]).includes(String(stuck.priority)) ? stuck.priority as Priority : 'normal',
    title: scope === 'org' ? `Cấp cho trợ lý AI: ${missing.join(', ')}` : `Cấp cho trợ lý AI (dự án ${projectId}): ${missing.join(', ')}`,
    description: `${code} đang bị chặn vì thiếu quyền:\n${missing.map((m) => `- ${m}`).join('\n')}\n\nVì sao cần: ${why}\n\nPhạm vi: ${scopeText}.\n\nĐã lập bởi ${ctx.actor.name}.`,
    business_reason: `Không có quyền này, ${code} phải dừng chờ người làm tay.`,
    acceptance_criteria: `Trợ lý AI có đủ quyền nêu trên (cấp vào kit/công cụ của dự án, bàn giao qua handover_project).\n${code} tự chạy lại và làm tiếp được.`,
    owner_provides: '',
    // RT-0451: the cloud has the iMac's authority, so a grant is anyone's (iMac or cloud, never the ops agent); only a step
    // that needs the physical iMac (macOS/Xcode, an owner-bound device sign-in) stays iMac-only.
    imac: physical,
    grant: true,
    approveNow: true,
    unblocker: true,
  });
  const grantId = filed.id ?? filed.duplicateOf;
  if (grantId === null) throw invalid(filed.reason === 'unknown_project' ? `Dự án ${projectId} không tồn tại.` : 'Không lập được yêu cầu cấp quyền.');
  if (filed.duplicateOf !== null && physical) {
    // An open request already asks for it and it needs the physical machine: make sure the iMac handles it.
    await ctx.env.DB.prepare("UPDATE requests SET requires_imac = 1 WHERE id = ? AND origin = 'ai_grant'").bind(grantId).run();
  }
  const grant = requestCode(grantId);
  const note = `${IMAC_WAIT_PREFIX} ${grant}: ${missing.join(', ')}. Tự chạy lại khi ${grant} xong.`.slice(0, 2000);
  if (stuck.status !== 'in_progress' || grantId === stuckId) return { grant, created: filed.id !== null, parked: false, note };
  const at = new Date().toISOString();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `UPDATE requests SET waiting_on = 'hub', waiting_note = ?, waiting_until = '', waiting_options = '', waiting_blocked_by = ?,
         claimed_by = '', claim_until = '', claim_account = '', updated_at = ? WHERE id = ?`,
    ).bind(note, grantId, at, stuckId),
    ctx.env.DB.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(stuckId),
    eventStmt(ctx, stuckId, 'waiting', note, at),
  ]);
  notify(ctx, stuckId, `${ctx.actor.name}: chờ iMac cấp quyền`, note, { callOwner: false, level: 'routine' });
  raiseBlockerSoon(ctx, grantId); // the grant takes the priority of what it holds up at once (RT-0555)
  return { grant, created: filed.id !== null, parked: true, note };
}

/**
 * RT-0946 chain: a grant request whose own session lacks the permission (the cloud refuses to widen its own access with
 * the hub-admin root key) used to file a grant for the grant, nesting RT-0943 → 0944 → 0946 → 0952 without end. A grant
 * never nests: it is marked "bắt buộc iMac xử lý", the cloud lets go of it and the iMac watcher grants it with full
 * authority (RT-0416).
 */
async function handToImac(ctx: Ctx, grantId: number, missing: string[]): Promise<ImacAccessResult> {
  const grant = requestCode(grantId);
  const note = `${IMAC_WAIT_PREFIX} ${grant} chuyển cho iMac (yêu cầu cấp quyền không lồng thêm yêu cầu cấp quyền): ${missing.join(', ')}.`.slice(0, 2000);
  const at = new Date().toISOString();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `UPDATE requests SET requires_imac = 1, waiting_on = '', waiting_note = '', waiting_until = '', waiting_options = '',
         waiting_blocked_by = NULL, claimed_by = '', claim_until = '', claim_account = '', updated_at = ? WHERE id = ?`,
    ).bind(at, grantId),
    ctx.env.DB.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(grantId),
    eventStmt(ctx, grantId, 'waiting', note, at),
  ]);
  return { grant, created: false, parked: true, note: `${note} Lưu bàn giao rồi dừng; iMac làm tiếp.` };
}
