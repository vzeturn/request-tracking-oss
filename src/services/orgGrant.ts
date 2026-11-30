import { eventStmt, type Ctx } from './context';
import { supplyFromKits } from './capabilityAutoSupply';
import type { Fetcher } from './flyMint';

/**
 * The hub grants a key it can already reach at org level by itself (RT-0704, ADR 0107): a permission that is a secret name
 * some kit holds (or a Fly deploy token it can mint) is copied into the kit of the asking project and of every sibling
 * project of its org that has a kit, with no request filed and nobody asked. Whatever it cannot supply is left to the
 * grant request (cloud or iMac). VAULT_*, hub-only Access tokens and RT_INSPECT_TOKEN are refused by `sourceOf`.
 * The audit trail is an event on the stuck request naming the keys and projects, never a value.
 */

const SECRET_NAME = /^[A-Z][A-Z0-9_]{2,}$/;

export interface OrgSupply { supplied: string[]; projects: string[]; left: string[] }

export async function orgProjects(ctx: Ctx, projectId: string): Promise<string[]> {
  const { results } = await ctx.env.DB.prepare(
    `SELECT p.id FROM projects p WHERE p.org = (SELECT org FROM projects WHERE id = ?) AND p.active = 1
       AND (p.id = ? OR EXISTS (SELECT 1 FROM cloud_kits k WHERE k.project_id = p.id)) ORDER BY p.id`,
  ).bind(projectId, projectId).all<{ id: string }>();
  return results.map((row) => row.id);
}

export async function supplyOrgWide(
  ctx: Ctx, stuckId: number, projectId: string, missing: string[], fetcher: Fetcher = fetch,
): Promise<OrgSupply> {
  const names = missing.filter((m) => SECRET_NAME.test(m));
  if (names.length === 0) return { supplied: [], projects: [], left: missing };
  const done = new Set<string>();
  const reached: string[] = [];
  for (const project of await orgProjects(ctx, projectId)) {
    const found = await supplyFromKits(ctx.env, project, names, fetcher);
    if (Object.keys(found).length) reached.push(project);
    // The asking project defines what counts as supplied; siblings get what they can.
    if (project === projectId) for (const name of Object.keys(found)) done.add(name);
  }
  const supplied = [...done];
  if (supplied.length) {
    const at = new Date().toISOString();
    await eventStmt(ctx, stuckId, 'org_grant', `Hub tự cấp ở cấp tổ chức: ${supplied.join(', ')} → ${reached.join(', ')} (không xin duyệt, không ghi giá trị)`, at).run();
  }
  return { supplied, projects: reached, left: missing.filter((m) => !done.has(m)) };
}
