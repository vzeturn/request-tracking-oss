import type { Env } from '../env';
import { HUB_ONLY_KIT_NAME, mergeKitSecrets, openKit } from './cloudPass';
import { flyAppOf, mintDeployToken, type Fetcher } from './flyMint';
import { inheritedKitNames, isSharedKit } from './sharedKits';

/**
 * The hub supplies a missing key on its own when another project's kit already holds it (RT-0482), so a request does not
 * wait for the iMac watcher, which may be switched off. Same rules as the watcher's supplier (agent/capability.py):
 * the exact name in another kit, or NAME_<PROJECT> as NAME from that project's kit. A FLY_API_TOKEN_<APP> is minted fresh
 * from a kit's FLY_ORG_TOKEN (RT-0485, `flyMint.ts`): the project's own kit first, then the keyring, then the rest. Since
 * RT-1068 the mint comes first, before any copy: a session asks for a Fly token it already has only when the value stopped
 * working (revoked root), and a copy from another kit is often the same dead value. The copy is the fallback when no org
 * token can mint. Files stay with the watcher or the owner.
 */

const DENIED = new Set(['RT_INSPECT_TOKEN']);
/**
 * Vault credentials (AppRole role and secret ids of the hub, the importer, any VAULT_* name; RT-0668): kept where they
 * are, never copied into another kit by the hub, in either name form. The owner hands them out himself.
 */
const VAULT_NAME = /^VAULT_/;
/** The project whose kit holds the keys that used to live only on the iMac; looked at first. */
export const KEYRING_PROJECT = 'request-tracking';
export const HUB_SUPPLIER = 'hub:capability';

/** A Fly org token name: FLY_ORG_TOKEN or FLY_ORG_TOKEN_<ORG> (one per Fly organisation, RT-1304). */
const FLY_ORG_NAME = /^FLY_ORG_TOKEN(_[A-Z0-9_]+)?$/;

interface KitNames { project_id: string; names: string[] }

async function allKitNames(env: Env): Promise<KitNames[]> {
  const { results } = await env.DB.prepare('SELECT project_id, names FROM cloud_kits ORDER BY project_id').all<{ project_id: string; names: string }>();
  const kits = results.map((row) => ({ project_id: row.project_id, names: JSON.parse(row.names) as string[] }));
  return [...kits.filter((kit) => kit.project_id === KEYRING_PROJECT), ...kits.filter((kit) => kit.project_id !== KEYRING_PROJECT)];
}

/** Where a secret for `projectId` can be copied from: [source project, name in that kit], or null. */
export function sourceOf(kits: KitNames[], projectId: string, name: string): [string, string] | null {
  // An ops channel's Access token is hub-only (RT-0609) and Vault credentials stay put (RT-0668): never copied into another
  // kit, in either name form (a NAME_<PROJECT> whose NAME is one of them starts the same way).
  if (DENIED.has(name) || HUB_ONLY_KIT_NAME.test(name) || VAULT_NAME.test(name)) return null;
  // A shared scope is inherited, never copied from: a key it holds is already in every session's kit (RT-1304).
  const others = kits.filter((kit) => kit.project_id !== projectId && !isSharedKit(kit.project_id));
  const exact = others.find((kit) => kit.names.includes(name));
  if (exact) return [exact.project_id, name];
  for (const kit of others) {
    const suffix = `_${kit.project_id.toUpperCase().replace(/-/g, '_')}`;
    const base = name.endsWith(suffix) ? name.slice(0, -suffix.length) : '';
    if (base && !HUB_ONLY_KIT_NAME.test(base) && kit.names.includes(base)) return [kit.project_id, base];
  }
  return null;
}

/**
 * Copies each secret name it finds a source for into `projectId`'s kit. Returns name -> source project for the ones
 * supplied; never a value.
 */
export async function supplyFromKits(
  env: Env, projectId: string, names: string[], fetcher: Fetcher = fetch,
): Promise<Record<string, string>> {
  if (names.length === 0) return {};
  const kits = await allKitNames(env);
  const found: Record<string, string> = {};
  // Already inherited from a shared scope: supplied with no copy, so the key stays in one place.
  const inherited = new Set(await inheritedKitNames(env, projectId));
  for (const name of names) if (inherited.has(name) && !DENIED.has(name)) found[name] = 'kit dùng chung của tổ chức';
  names = names.filter((name) => !found[name]);
  if (names.length === 0) return found;
  const values: Record<string, string> = {};
  const opened = new Map<string, Record<string, string>>();
  const flyNames = names.filter((name) => flyAppOf(name) && !DENIED.has(name));
  if (flyNames.length) {
    const orgTokens = await orgTokensFor(env, kits, projectId, opened);
    for (const name of flyNames) {
      const app = flyAppOf(name)!; // filtered above
      const token = orgTokens.length ? await mintDeployToken(orgTokens, app, fetcher) : null;
      if (!token) continue;
      values[name] = token;
      found[name] = `FLY_ORG_TOKEN (token deploy riêng app ${app})`;
      console.info(JSON.stringify({ event: 'fly_token_minted', project: projectId, app }));
    }
  }
  for (const name of names) {
    if (found[name]) continue;
    const source = sourceOf(kits, projectId, name);
    if (!source) continue;
    const [project, key] = source;
    if (!opened.has(project)) opened.set(project, await openKit(env, project));
    const value = opened.get(project)?.[key];
    if (!value) continue;
    values[name] = value;
    found[name] = project;
  }
  if (Object.keys(values).length) await mergeKitSecrets(env, projectId, values, HUB_SUPPLIER);
  return found;
}

/** Distinct FLY_ORG_TOKEN values: `projectId`'s own kit first, then the keyring, then every other kit. */
async function orgTokensFor(
  env: Env, kits: KitNames[], projectId: string, opened: Map<string, Record<string, string>>,
): Promise<string[]> {
  const order = [projectId, ...kits.map((kit) => kit.project_id).filter((id) => id !== projectId)];
  const tokens: string[] = [];
  for (const project of order) {
    const orgNames = kits.find((k) => k.project_id === project)?.names.filter((n) => FLY_ORG_NAME.test(n)) ?? [];
    if (orgNames.length === 0) continue;
    if (!opened.has(project)) opened.set(project, await openKit(env, project));
    for (const name of orgNames) {
      const token = opened.get(project)?.[name];
      if (token && !tokens.includes(token)) tokens.push(token);
    }
  }
  return tokens;
}
