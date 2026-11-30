import { forbidden, invalid, type Env } from '../env';
import { PRIORITIES, requestCode, type Priority } from '../shared';
import { fileProposal } from './aiLoop';
import { eventStmt, type Ctx } from './context';
import { notify } from './notify';
import { raiseBlockerSoon } from './blockerLane';
import { loadRow } from './requests';
import { tierOf, type DecisionAsk } from './decisionAsk';
import { autonomyPause } from './autonomyPause';
import { getSetting, setSetting } from './settings';

/**
 * Capability upgrades the hub AI decides itself (ADR 0122, RT-1041). When work stalls because the hub, the cloud
 * sessions or a project lacks a capability (a tool, an MCP channel, a check, a console operation, an integration) and
 * nothing in the kits gives it, the AI files an urgent upgrade request on the project that must build it: origin
 * 'ai_upgrade', approved at once, marked "Gỡ chặn" and raised to the priority of what it holds up. The stuck request
 * waits on the hub with the upgrade as blocker and resumes by itself when it is delivered (resumeHubWaits).
 *
 * What only the owner decides stays with the owner: money, legal acts, secrets, destructive operations, physical steps
 * or autonomy paused (tierOf) file the upgrade held for the owner. The policy (setting `ai_upgrade_policy`) can switch
 * self-approval off and caps self-approved upgrades per rolling 24 hours, so a loop cannot flood the queue; past the
 * cap an upgrade is still filed, but waits for the owner.
 */

export const UPGRADE_WAIT_PREFIX = '[chờ nâng cấp năng lực]';
export const POLICY_KEY = 'ai_upgrade_policy';
/** Where hub and cloud upgrades are built: the RT hub itself. */
export const HUB_PROJECT = 'request-tracking';

export type UpgradeTarget = 'hub' | 'cloud' | 'project';
export interface UpgradePolicy { enabled: boolean; daily_cap: number }
export const DEFAULT_POLICY: UpgradePolicy = { enabled: true, daily_cap: 20 };

export interface UpgradeInput {
  target?: unknown; project_id?: unknown; missing?: unknown; why?: unknown; priority?: unknown;
}
export interface UpgradeResult {
  upgrade: string; created: boolean; approved: boolean; parked: boolean; reason: string; note: string;
}

const text = (value: unknown, max: number): string => String(value ?? '').trim().slice(0, max);
const TARGETS: readonly UpgradeTarget[] = ['hub', 'cloud', 'project'];
const TARGET_LABEL: Record<UpgradeTarget, string> = { hub: 'AI hub', cloud: 'cloud AI', project: 'dự án' };

export function parsePolicy(raw: string): UpgradePolicy {
  if (!raw) return { ...DEFAULT_POLICY };
  try {
    const value = JSON.parse(raw) as Partial<UpgradePolicy>;
    const cap = Number(value.daily_cap);
    return {
      enabled: typeof value.enabled === 'boolean' ? value.enabled : DEFAULT_POLICY.enabled,
      daily_cap: Number.isInteger(cap) && cap >= 0 && cap <= 200 ? cap : DEFAULT_POLICY.daily_cap,
    };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'ai_upgrade_policy_unreadable', error: String(error) }));
    return { ...DEFAULT_POLICY };
  }
}

export async function loadPolicy(env: Env): Promise<UpgradePolicy> {
  return parsePolicy(await getSetting(env, POLICY_KEY));
}

/** Reads (no field) or changes the policy; only the owner or an AI agent acting for the owner. */
export async function setUpgradePolicy(ctx: Ctx, input: Record<string, unknown>): Promise<{ policy: UpgradePolicy; default: UpgradePolicy }> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const policy = await loadPolicy(ctx.env);
  if ('enabled' in input) {
    if (input.enabled === null) policy.enabled = DEFAULT_POLICY.enabled;
    else if (typeof input.enabled === 'boolean') policy.enabled = input.enabled;
    else throw invalid('enabled phải là true/false/null.');
  }
  if ('daily_cap' in input) {
    const cap = input.daily_cap === null ? DEFAULT_POLICY.daily_cap : Number(input.daily_cap);
    if (!Number.isInteger(cap) || cap < 0 || cap > 200) throw invalid('daily_cap phải là số nguyên 0-200 hoặc null.');
    policy.daily_cap = cap;
  }
  if ('enabled' in input || 'daily_cap' in input) await setSetting(ctx.env, POLICY_KEY, JSON.stringify(policy), new Date().toISOString());
  return { policy, default: DEFAULT_POLICY };
}

/** Self-approved upgrades in the last 24 hours. */
async function approvedToday(env: Env, now: number): Promise<number> {
  const since = new Date(now - 24 * 3_600_000).toISOString();
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM requests WHERE origin = 'ai_upgrade' AND decided_by IS NOT NULL AND decided_by <> '' AND created_at >= ?",
  ).bind(since).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

function guardAsk(missing: string[], why: string): DecisionAsk {
  return {
    question: `Nâng cấp năng lực: ${missing.join(', ')}?`,
    header: 'Nâng cấp',
    multiSelect: false,
    options: [
      { label: 'Lập và làm ngay', description: 'Tự duyệt, ưu tiên khẩn', risk: 'low', recommended: true },
      { label: 'Bỏ qua', description: 'Làm phần còn lại', risk: 'low', recommended: false },
    ],
    analysis: { need: missing.join(', '), why, impactIfNo: 'Việc đang chờ năng lực này đứng yên.' },
  };
}

/** Why the upgrade cannot be self-approved, or '' when the hub approves it itself. */
async function ownerReason(ctx: Ctx, missing: string[], why: string, now: number): Promise<string> {
  const tier = tierOf(guardAsk(missing, why), `${missing.join('\n')}\n${why}`, (await autonomyPause(ctx.env)).paused);
  if (tier.tier === 'owner') return tier.reason;
  const policy = await loadPolicy(ctx.env);
  if (!policy.enabled) return 'AI hub tự duyệt nâng cấp năng lực đang tắt (ai_upgrade_policy)';
  if (await approvedToday(ctx.env, now) >= policy.daily_cap) return `đã tự duyệt ${policy.daily_cap} nâng cấp trong 24 giờ (trần chống vòng lặp)`;
  return '';
}

export async function requestUpgrade(ctx: Ctx, stuckId: number | null, raw: UpgradeInput, now = Date.now()): Promise<UpgradeResult> {
  if (ctx.actor.kind !== 'agent' && ctx.actor.kind !== 'owner') throw forbidden();
  const stuck = stuckId === null ? null : await loadRow(ctx, stuckId);
  const target = text(raw.target, 20) as UpgradeTarget;
  if (!TARGETS.includes(target)) throw invalid('target phải là hub, cloud hoặc project.', { target: 'hub | cloud | project' });
  const missing = (Array.isArray(raw.missing) ? raw.missing : [raw.missing]).map((m) => text(m, 300)).filter(Boolean).slice(0, 10);
  if (missing.length === 0) throw invalid('Nêu năng lực còn thiếu.', { missing: 'Bắt buộc.' });
  const why = text(raw.why, 2000);
  if (!why) throw invalid('Nêu vì sao cần năng lực này.', { why: 'Bắt buộc.' });
  const projectId = target === 'project' ? text(raw.project_id, 100) || String(stuck?.project_id ?? '') : HUB_PROJECT;
  if (!projectId) throw invalid('Nêu project_id của dự án cần nâng cấp.', { project_id: 'Bắt buộc với target project.' });
  const askedPriority = text(raw.priority, 10) || String(stuck?.priority ?? 'urgent');
  const priority: Priority = (PRIORITIES as readonly string[]).includes(askedPriority) ? askedPriority as Priority : 'urgent';
  const reason = await ownerReason(ctx, missing, why, now);
  const approved = reason === '';
  const code = stuck ? requestCode(stuckId as number) : '';
  const filed = await fileProposal(ctx.env, {
    project_id: projectId,
    priority,
    title: `Nâng cấp năng lực ${TARGET_LABEL[target]}: ${missing.join(', ')}`,
    description: [
      `${TARGET_LABEL[target]} (${projectId}) thiếu năng lực:\n${missing.map((m) => `- ${m}`).join('\n')}`,
      `Vì sao cần: ${why}`,
      code ? `Đang chặn ${code}; ${code} tự chạy lại khi yêu cầu này được bàn giao.` : '',
      `Đã lập bởi ${ctx.actor.name}.`,
    ].filter(Boolean).join('\n\n'),
    business_reason: code ? `Không có năng lực này, ${code} và việc tương tự phải đứng chờ.` : 'Không có năng lực này, việc tương tự phải đứng chờ.',
    acceptance_criteria: `Năng lực nêu trên chạy được trên production (công cụ, kênh hoặc kiểm tra dùng được bởi AI hub/cloud).\nĐã bàn giao qua handover_project, tài liệu cập nhật.${code ? `\n${code} tự chạy lại và làm tiếp được.` : ''}`,
    owner_provides: '',
    upgrade: true,
    approveNow: approved,
    ownerHold: !approved,
    unblocker: true,
    footer: approved
      ? '_Nâng cấp năng lực khẩn cấp do AI hub tự lập và tự duyệt (ADR 0122): làm ngay theo best practice; việc bị chặn tự chạy lại khi yêu cầu này xong._'
      : `_Nâng cấp năng lực do AI hub lập nhưng chờ chủ dự án duyệt: ${reason}._`,
  });
  const upgradeId = filed.id ?? filed.duplicateOf;
  if (upgradeId === null) throw invalid(filed.reason === 'unknown_project' ? `Dự án ${projectId} không tồn tại.` : 'Không lập được yêu cầu nâng cấp.');
  const upgrade = requestCode(upgradeId);
  const note = `${UPGRADE_WAIT_PREFIX} ${upgrade}: ${missing.join(', ')}. Tự chạy lại khi ${upgrade} xong.`.slice(0, 2000);
  const live = await ctx.env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(upgradeId).first<string>('status');
  const base = { upgrade, created: filed.id !== null, approved: live !== 'submitted' && live !== null, reason };
  if (!stuck || stuck.status !== 'in_progress' || upgradeId === stuckId) return { ...base, parked: false, note };
  const at = new Date(now).toISOString();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `UPDATE requests SET waiting_on = 'hub', waiting_note = ?, waiting_until = '', waiting_options = '', waiting_blocked_by = ?,
         claimed_by = '', claim_until = '', claim_account = '', updated_at = ? WHERE id = ?`,
    ).bind(note, upgradeId, at, stuckId),
    ctx.env.DB.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(stuckId),
    eventStmt(ctx, stuckId as number, 'waiting', note, at),
  ]);
  notify(ctx, stuckId as number, `${ctx.actor.name}: chờ nâng cấp năng lực`, note, { callOwner: false, level: 'routine' });
  raiseBlockerSoon(ctx, upgradeId); // the upgrade takes the priority of what it holds up (RT-0555)
  return { ...base, parked: true, note: `${note} Lưu bàn giao rồi dừng.` };
}
