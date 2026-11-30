import type { Env } from '../env';

/**
 * Organisation-wide shared kits (RT-1304, ADR 0148). A key every project uses (GitHub, Cloudflare, the Fly org token,
 * AWS, Sentry, the Docker host) is stored once in a shared scope instead of being copied into every project kit:
 * `_shared` for all projects, `_org-<org>` for the projects of one organisation. What a session, a kit key or a pull
 * receives is the layers merged, the more specific one winning: _shared, then the organisation, then the project's own
 * kit. Shared scopes are rows of cloud_kits like any kit, so the daily expiry sweep checks and renews them the same way.
 */

export const SHARED_ALL = '_shared';
const ORG_PREFIX = '_org-';

export const orgKitId = (org: string): string => `${ORG_PREFIX}${org}`;
export const isSharedKit = (id: string): boolean => id === SHARED_ALL || id.startsWith(ORG_PREFIX);

/** True when `id` names a shared scope that may hold a kit: _shared, or _org-<an existing organisation>. */
export async function sharedKitExists(env: Env, id: string): Promise<boolean> {
  if (id === SHARED_ALL) return true;
  if (!id.startsWith(ORG_PREFIX)) return false;
  return (await env.DB.prepare('SELECT id FROM orgs WHERE id = ?').bind(id.slice(ORG_PREFIX.length)).first()) !== null;
}

/** The shared scopes a project inherits, least specific first; none for a shared scope itself or an unknown project. */
export async function sharedScopesOf(env: Env, projectId: string): Promise<string[]> {
  if (isSharedKit(projectId)) return [];
  const org = await env.DB.prepare('SELECT org FROM projects WHERE id = ?').bind(projectId).first<string>('org');
  if (org === null) return [];
  return org ? [SHARED_ALL, orgKitId(org)] : [SHARED_ALL];
}

/** The key names `projectId` inherits from its shared scopes (names only). */
export async function inheritedKitNames(env: Env, projectId: string): Promise<string[]> {
  const scopes = await sharedScopesOf(env, projectId);
  if (scopes.length === 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT names FROM cloud_kits WHERE project_id IN (${scopes.map(() => '?').join(', ')})`,
  ).bind(...scopes).all<{ names: string }>();
  return [...new Set(results.flatMap((row) => JSON.parse(row.names) as string[]))].sort();
}

/** Own names plus inherited ones: what a session of `projectId` can read. */
export async function effectiveKitNames(env: Env, projectId: string): Promise<string[]> {
  const own = await env.DB.prepare('SELECT names FROM cloud_kits WHERE project_id = ?').bind(projectId).first<string>('names');
  return [...new Set([...(own ? (JSON.parse(own) as string[]) : []), ...(await inheritedKitNames(env, projectId))])].sort();
}

/** The project a request about a shared scope's key is filed on (the hub's own project). */
export const SHARED_KIT_HOME_PROJECT = 'request-tracking';
