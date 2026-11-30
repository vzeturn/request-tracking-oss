import { AppError, invalid } from '../env';
import type { Ctx } from './context';
import { libraryTenants } from './library';
import { httpLibraryClient, type LibraryClient } from './libraryClient';

/**
 * The customers (tenants) of a SaaS project, for the "which customer" pickers (RT-0271). Read live from the project
 * through its ops channel, the same way as the project library. A project that has not handed its library tools over,
 * or does not answer, simply has no list: the picker is hidden, nothing fails.
 */

export interface TenantOption { tenant_id: string; name: string }
/** Why there is no list: 'unreachable' (the project's machine may be asleep, worth retrying), 'off' (no channel, tool off, bad answer), 'forbidden' (not allowed to see it). */
export type TenantReason = 'unreachable' | 'off' | 'forbidden';
export interface TenantOptions { available: boolean; tenants: TenantOption[]; reason?: TenantReason }
const TRANSIENT_CODES = new Set(['PROJECT_UNREACHABLE', 'PROJECT_TIMEOUT']);

export const TENANT_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

export async function tenantOptions(ctx: Ctx, projectId: string, client: LibraryClient = httpLibraryClient): Promise<TenantOptions> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'partner') return { available: false, tenants: [], reason: 'forbidden' };
  try {
    const { tenants } = await libraryTenants(ctx, projectId, {}, client);
    return {
      available: true,
      tenants: tenants.filter((t) => TENANT_ID_RE.test(t.tenant_id))
        .map((t) => ({ tenant_id: t.tenant_id, name: (t.name || t.tenant_id).slice(0, 120) }))
        .sort((a, b) => a.name.localeCompare(b.name, 'vi')),
    };
  } catch (error) {
    // Not found (another organisation's project) stays an error; "no channel / tool off / no answer" is just no list.
    if (error instanceof AppError && error.status === 404) throw error;
    console.warn(JSON.stringify({ event: 'tenant_options_unavailable', project: projectId, code: error instanceof AppError ? error.code : 'INTERNAL' }));
    const reason: TenantReason = error instanceof AppError && TRANSIENT_CODES.has(error.code) ? 'unreachable' : 'off';
    return { available: false, tenants: [], reason };
  }
}

/** The optional tenant a create call carries: both empty, or a well-formed id with its display name. */
export function tenantOf(raw: unknown): { tenant_id: string; tenant_name: string } {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = typeof body.tenant_id === 'string' ? body.tenant_id.trim() : '';
  if (!id) return { tenant_id: '', tenant_name: '' };
  if (!TENANT_ID_RE.test(id)) throw invalid('Mã khách hàng không hợp lệ.', { tenant_id: 'Chọn lại khách hàng.' });
  const name = typeof body.tenant_name === 'string' ? body.tenant_name.trim().slice(0, 120) : '';
  return { tenant_id: id, tenant_name: name || id };
}
