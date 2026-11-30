import { AppError, invalid, notFound } from '../env';
import { scopedOrg, type Ctx } from './context';
import { httpLibraryClient, type LibraryClient } from './libraryClient';
import { loadOpsChannel, parsePolicy, cleanPolicy, type OpsChannel } from './opsChannel';
import { vaultReady } from './opsVault';
import { isLibraryAdmin } from './stepup';
import type { ProjectKind } from '../shared';

/**
 * Project library (ADR 0039): each organisation sees its own projects (the owner sees all), their consoles, tenants
 * and admin accounts, fetched live through the project's ops channel. Nothing but the audit is stored by the hub.
 */

export const LIBRARY_TOOLS = {
  overview: 'library_overview', tenants: 'library_tenants', accounts: 'library_accounts', action: 'library_account_action',
  // Step-by-step customer onboarding for SaaS projects (ADR 0042).
  onboarding_schema: 'library_onboarding_schema', onboarding_state: 'library_onboarding_state', onboarding_step: 'library_onboarding_step',
} as const;
export type LibraryTool = keyof typeof LIBRARY_TOOLS;
/** Tools that change something on the project; they must be in the policy's write list. */
const WRITE_TOOLS: ReadonlySet<LibraryTool> = new Set<LibraryTool>(['action', 'onboarding_step']);
const NO_TOOLS: Record<LibraryTool, boolean> = {
  overview: false, tenants: false, accounts: false, action: false, onboarding_schema: false, onboarding_state: false, onboarding_step: false,
};

export const ACCOUNT_ACTIONS = ['create', 'reset_password', 'reset_mfa', 'reset_passkeys', 'unlock'] as const;
export type AccountAction = (typeof ACCOUNT_ACTIONS)[number];

export interface LibraryProject {
  id: string; name: string; org: string; org_name: string; description: string; kind: ProjectKind;
  channel: boolean; tools: Record<LibraryTool, boolean>; can_act: boolean; unsupported: string[];
}

export interface LibraryIndex { owner: boolean; org_admin: boolean; projects: LibraryProject[] }

type ProjectRow = {
  id: string; name: string; org: string; org_name: string | null; description: string; kind: string; tool_policy: string | null;
};

const toolsOf = (policyRaw: string | null): Record<LibraryTool, boolean> => {
  const policy = cleanPolicy(parsePolicy(policyRaw ?? '{}'));
  const reads = new Set(policy.read_tools);
  const writes = new Set(policy.write_tools);
  const out = { ...NO_TOOLS };
  for (const key of Object.keys(LIBRARY_TOOLS) as LibraryTool[]) out[key] = (WRITE_TOOLS.has(key) ? writes : reads).has(LIBRARY_TOOLS[key]);
  return out;
};

/** Projects the viewer may see in the library. */
export async function listLibrary(ctx: Ctx): Promise<LibraryIndex> {
  const org = scopedOrg(ctx);
  const { results } = await ctx.env.DB.prepare(
    `SELECT p.id, p.name, p.org, o.name AS org_name, p.description, p.kind, x.tool_policy FROM projects p
     LEFT JOIN orgs o ON o.id = p.org LEFT JOIN project_ops x ON x.project_id = p.id
     WHERE p.active = 1 ${org === null ? '' : 'AND p.org = ?'} ORDER BY p.sort, p.name`,
  ).bind(...(org === null ? [] : [org])).all<ProjectRow>();
  const admin = await isLibraryAdmin(ctx);
  // Actions a project already answered UNSUPPORTED for are shown greyed (per scope).
  const { results: refused } = await ctx.env.DB.prepare(
    `SELECT DISTINCT project_id, scope, action FROM library_actions WHERE result = 'unsupported'
     ${org === null ? '' : 'AND org = ?'}`,
  ).bind(...(org === null ? [] : [org])).all<{ project_id: string; scope: string; action: string }>();
  return {
    owner: ctx.actor.kind === 'owner',
    org_admin: admin,
    projects: results.map((row) => {
      const channel = row.tool_policy !== null;
      const tools = channel ? toolsOf(row.tool_policy) : { ...NO_TOOLS };
      const kind: ProjectKind = row.kind === 'dedicated' ? 'dedicated' : 'saas';
      return {
        id: row.id, name: row.name, org: row.org, org_name: row.org_name ?? row.org, description: row.description, kind, channel, tools,
        can_act: admin && tools.action && (ctx.actor.kind === 'owner' || ctx.actor.org === row.org),
        unsupported: refused.filter((r) => r.project_id === row.id).map((r) => `${r.scope}:${r.action}`),
      };
    }),
  };
}

/** The project when the viewer may see it; another organisation's project is "not found", never "forbidden". */
export async function visibleProject(ctx: Ctx, projectId: string): Promise<{ id: string; name: string; org: string }> {
  const org = scopedOrg(ctx);
  const row = await ctx.env.DB.prepare(`SELECT id, name, org FROM projects WHERE id = ? AND active = 1 ${org === null ? '' : 'AND org = ?'}`)
    .bind(projectId, ...(org === null ? [] : [org])).first<{ id: string; name: string; org: string }>();
  if (!row) throw notFound('Không tìm thấy dự án.');
  return row;
}

/** The project's ops channel with the given library tool allowed by its handover policy. */
export async function libraryChannel(ctx: Ctx, projectId: string, tool: LibraryTool): Promise<OpsChannel> {
  if (!vaultReady(ctx.env)) throw new AppError(503, 'LIBRARY_UNAVAILABLE', 'Hub chưa mở được kho khoá vận hành.');
  const channel = await loadOpsChannel(ctx.env, projectId);
  if (!channel) throw new AppError(409, 'NO_OPS_CHANNEL', 'Dự án này chưa bàn giao bảng quản trị cho hub; chỉ xem được thông tin.');
  const name = LIBRARY_TOOLS[tool];
  const list = WRITE_TOOLS.has(tool) ? channel.policy.write_tools : channel.policy.read_tools;
  if (!list.includes(name)) throw new AppError(409, 'TOOL_NOT_ALLOWED', `Dự án chưa bật công cụ ${name} cho hub.`);
  return channel;
}

export const str = (value: unknown): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));
export const strOrNull = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
export const badAnswer = () => new AppError(502, 'PROJECT_BAD_ANSWER', 'Bảng quản trị của dự án trả lời không đúng định dạng.');

export interface Deployment { name: string; url: string; environment: string; version: string; status: string; updated_at: string }
export interface Overview {
  console_url: string; environment: string; version: string; status: string; tenants_count: number | null; notes: string;
  /** Optional, for dedicated apps (ADR 0042): the customer the app belongs to and where it runs. */
  customer_name: string; deployments: Deployment[];
}

const statusOf = (value: unknown): string => (['ok', 'degraded', 'down'].includes(str(value)) ? str(value) : 'unknown');
const httpsOrEmpty = (value: unknown): string => (/^https:\/\//.test(str(value)) ? str(value).slice(0, 500) : '');
export interface Tenant {
  tenant_id: string; name: string; hosts: string[]; status: string; plan: string | null; created_at: string;
  /** Optional (RT-0228): where the tenant's on-site agent is installed from, and the one-line install command. */
  agent_install_url: string | null; agent_install_command: string | null;
}
export interface Account {
  account_id: string; login: string; display_name: string; email: string | null; role: string; active: boolean; locked: boolean;
  mfa_enabled: boolean; passkeys: number; last_sign_in_at: string | null;
}

/** Only the contract's fields pass: a hash or secret a project sent by mistake never reaches the browser. */
export async function libraryOverview(ctx: Ctx, projectId: string, client: LibraryClient = httpLibraryClient): Promise<Overview> {
  await visibleProject(ctx, projectId);
  const raw = await client.call(await libraryChannel(ctx, projectId, 'overview'), LIBRARY_TOOLS.overview, {});
  const deployments = Array.isArray(raw.deployments) ? (raw.deployments as unknown[]) : [];
  return {
    console_url: httpsOrEmpty(raw.console_url), environment: str(raw.environment).slice(0, 60),
    version: str(raw.version).slice(0, 60), status: statusOf(raw.status), tenants_count: Number.isFinite(raw.tenants_count) ? Number(raw.tenants_count) : null,
    notes: str(raw.notes).slice(0, 2000), customer_name: str(raw.customer_name).slice(0, 200),
    deployments: deployments.filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object').slice(0, 20).map((d) => ({
      name: str(d.name).slice(0, 120), url: httpsOrEmpty(d.url), environment: str(d.environment).slice(0, 60),
      version: str(d.version).slice(0, 60), status: statusOf(d.status), updated_at: str(d.updated_at).slice(0, 40),
    })),
  };
}

export async function libraryTenants(
  ctx: Ctx, projectId: string, input: { query?: string; cursor?: string }, client: LibraryClient = httpLibraryClient,
): Promise<{ tenants: Tenant[]; next_cursor: string | null }> {
  await visibleProject(ctx, projectId);
  const args: Record<string, unknown> = { limit: 200 };
  if (input.query?.trim()) args.query = input.query.trim().slice(0, 100);
  if (input.cursor) args.cursor = input.cursor.slice(0, 500);
  const raw = await client.call(await libraryChannel(ctx, projectId, 'tenants'), LIBRARY_TOOLS.tenants, args);
  if (!Array.isArray(raw.tenants)) throw badAnswer();
  return {
    tenants: (raw.tenants as Array<Record<string, unknown>>).filter((t) => t && typeof t === 'object').map((t) => ({
      tenant_id: str(t.tenant_id), name: str(t.name), hosts: Array.isArray(t.hosts) ? t.hosts.map(str).slice(0, 20) : [],
      status: str(t.status), plan: strOrNull(t.plan), created_at: str(t.created_at),
      agent_install_url: /^https:\/\//.test(str(t.agent_install_url)) ? str(t.agent_install_url).slice(0, 500) : null,
      agent_install_command: strOrNull(t.agent_install_command)?.slice(0, 1000) ?? null,
    })),
    next_cursor: strOrNull(raw.next_cursor),
  };
}

export const SCOPES = ['platform', 'tenant'] as const;

export function scopeOf(scope: unknown, tenantId: unknown): { scope: 'platform' | 'tenant'; tenant_id: string } {
  if (scope !== 'platform' && scope !== 'tenant') throw invalid('Phạm vi phải là platform hoặc tenant.', { scope: 'Chọn phạm vi.' });
  const tenant = typeof tenantId === 'string' ? tenantId.trim() : '';
  if (scope === 'tenant' && !/^[A-Za-z0-9_.:-]{1,100}$/.test(tenant)) throw invalid('Thiếu mã khách hàng.', { tenant_id: 'Chọn khách hàng.' });
  return { scope, tenant_id: scope === 'tenant' ? tenant : '' };
}

export async function libraryAccounts(
  ctx: Ctx, projectId: string, input: { scope?: string; tenant_id?: string }, client: LibraryClient = httpLibraryClient,
): Promise<{ accounts: Account[] }> {
  await visibleProject(ctx, projectId);
  const where = scopeOf(input.scope, input.tenant_id);
  const args: Record<string, unknown> = { scope: where.scope, ...(where.tenant_id ? { tenant_id: where.tenant_id } : {}) };
  const raw = await client.call(await libraryChannel(ctx, projectId, 'accounts'), LIBRARY_TOOLS.accounts, args);
  if (!Array.isArray(raw.accounts)) throw badAnswer();
  return {
    accounts: (raw.accounts as Array<Record<string, unknown>>).filter((a) => a && typeof a === 'object').map((a) => ({
      account_id: str(a.account_id), login: str(a.login), display_name: str(a.display_name), email: strOrNull(a.email), role: str(a.role),
      active: a.active === true, locked: a.locked === true, mfa_enabled: a.mfa_enabled === true,
      passkeys: Number.isFinite(a.passkeys) ? Number(a.passkeys) : 0, last_sign_in_at: strOrNull(a.last_sign_in_at),
    })),
  };
}
