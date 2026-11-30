import { forbidden, invalid, notFound, nowIso, type Env } from '../env';
import { REQUEST_TYPES, TRIAGE_TIERS, type ApprovalPolicyDto, type RequestType } from '../shared';
import { isStaff, type Ctx } from './context';

/**
 * Per-project rules for the AI approving routine requests on the owner's behalf (ADR 0028). A project without a row
 * gets the defaults below (on, every tier, 40 hours: RT-0419). TRIAGE_AUTO_APPROVE='0' turns it off everywhere.
 */
export interface ApprovalPolicy {
  enabled: boolean;
  tiers: (typeof TRIAGE_TIERS)[number][];
  max_hours: number;
  exclude_types: RequestType[];
}

type Tier = (typeof TRIAGE_TIERS)[number];
type Row = Record<string, unknown>;

// RT-0419: every tier and up to 40 hours; only what is truly concerning waits for the owner.
export const DEFAULT_POLICY: ApprovalPolicy = { enabled: true, tiers: ['simple', 'standard', 'hard'], max_hours: 40, exclude_types: [] };
export const MAX_POLICY_HOURS = 40;

const listOf = <T extends string>(text: unknown, allowed: readonly T[]): T[] =>
  String(text ?? '').split(',').map((item) => item.trim()).filter((item): item is T => (allowed as readonly string[]).includes(item));

function toPolicy(row: Row | null): ApprovalPolicy {
  if (!row) return { ...DEFAULT_POLICY };
  return {
    enabled: row.enabled === 1,
    tiers: listOf<Tier>(row.tiers, TRIAGE_TIERS),
    max_hours: Number(row.max_hours) > 0 ? Number(row.max_hours) : DEFAULT_POLICY.max_hours,
    exclude_types: listOf<RequestType>(row.exclude_types, REQUEST_TYPES),
  };
}

const globallyOff = (env: Env): boolean => env.TRIAGE_AUTO_APPROVE === '0';

/** The policy the pre-review applies to a project: off when the kill switch is set. */
export async function policyFor(env: Env, projectId: string): Promise<ApprovalPolicy> {
  const row = await env.DB.prepare('SELECT * FROM approval_policy WHERE project_id = ?').bind(projectId).first<Row>();
  const policy = toPolicy(row);
  return globallyOff(env) ? { ...policy, enabled: false } : policy;
}

async function readDto(ctx: Ctx, projectId: string): Promise<ApprovalPolicyDto> {
  const db = ctx.env.DB;
  const [project, row] = await Promise.all([
    db.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first<Row>(),
    db.prepare('SELECT * FROM approval_policy WHERE project_id = ?').bind(projectId).first<Row>(),
  ]);
  if (!project) throw notFound('Không tìm thấy dự án.');
  return {
    project_id: projectId, ...toPolicy(row),
    updated_at: (row?.updated_at as string) ?? null, updated_by: (row?.updated_by as string) ?? null,
    globally_off: globallyOff(ctx.env),
  };
}

/** Owner and agent only: the partner never sees or changes how their requests get approved. */
export async function getApprovalPolicy(ctx: Ctx, projectId: string): Promise<ApprovalPolicyDto> {
  if (!isStaff(ctx)) throw forbidden();
  return readDto(ctx, projectId);
}

export interface ApprovalPolicyInput { enabled?: unknown; tiers?: unknown; max_hours?: unknown; exclude_types?: unknown }

function pickList<T extends string>(value: unknown, allowed: readonly T[], field: string): T[] {
  if (!Array.isArray(value) || value.some((item) => !(allowed as readonly string[]).includes(String(item)))) {
    throw invalid('Danh sách không hợp lệ.', { [field]: `Chỉ gồm: ${allowed.join(', ')}.` });
  }
  return [...new Set(value.map(String))] as T[];
}

/** Changes only the fields given; the others keep their current value. */
export async function saveApprovalPolicy(ctx: Ctx, projectId: string, input: ApprovalPolicyInput): Promise<ApprovalPolicyDto> {
  if (!isStaff(ctx)) throw forbidden();
  const current = await readDto(ctx, projectId);
  const next: ApprovalPolicy = { enabled: current.enabled, tiers: current.tiers, max_hours: current.max_hours, exclude_types: current.exclude_types };
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw invalid('Bật/tắt không hợp lệ.', { enabled: 'Chọn bật hoặc tắt.' });
    next.enabled = input.enabled;
  }
  if (input.tiers !== undefined) next.tiers = pickList<Tier>(input.tiers, TRIAGE_TIERS, 'tiers');
  if (input.exclude_types !== undefined) next.exclude_types = pickList<RequestType>(input.exclude_types, REQUEST_TYPES, 'exclude_types');
  if (input.max_hours !== undefined) {
    const hours = Number(input.max_hours);
    if (typeof input.max_hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > MAX_POLICY_HOURS) {
      throw invalid(`Số giờ tối đa: lớn hơn 0 và không quá ${MAX_POLICY_HOURS}.`, { max_hours: `0–${MAX_POLICY_HOURS} giờ.` });
    }
    next.max_hours = Math.round(hours * 10) / 10;
  }
  if (next.enabled && !next.tiers.length) throw invalid('Chọn ít nhất một mức độ khó được tự duyệt.', { tiers: 'Chọn ít nhất một mức.' });
  await ctx.env.DB.prepare(
    `INSERT INTO approval_policy (project_id, enabled, tiers, max_hours, exclude_types, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id) DO UPDATE SET enabled = excluded.enabled, tiers = excluded.tiers, max_hours = excluded.max_hours,
       exclude_types = excluded.exclude_types, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).bind(projectId, next.enabled ? 1 : 0, next.tiers.join(','), next.max_hours, next.exclude_types.join(','), nowIso(), ctx.actor.name).run();
  console.info(JSON.stringify({ event: 'approval_policy_saved', project: projectId, by: ctx.actor.id, ...next }));
  return readDto(ctx, projectId);
}
