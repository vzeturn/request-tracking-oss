import { forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { trustedKitActor } from './kitVault';

/**
 * Key registry (RT-1119): a description for each name in a project kit. Descriptions never hold a value; the sweep
 * ledger (kit_key_meta) supplies expiry and the last probe result.
 */

export const REGISTRY_FIELDS = ['provider', 'account_id', 'resource', 'purpose', 'scope', 'used_by', 'used_where', 'check_how', 'issued_by'] as const;
export type RegistryField = (typeof REGISTRY_FIELDS)[number];
export type KeyMeta = Partial<Record<RegistryField, string>>;
/** Without these a key cannot be told apart from another one of the same provider. */
export const REQUIRED_FIELDS: readonly RegistryField[] = ['provider', 'purpose', 'used_where'];
const MAX_FIELD = 400;

export interface KeyRecord extends Record<RegistryField, string> {
  project_id: string; name: string; expires_at: string; last_checked_at: string; last_status: string;
}

function clean(name: string, raw: unknown): KeyMeta {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid(`meta.${name} must be an object.`);
  const out: KeyMeta = {};
  for (const [field, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(REGISTRY_FIELDS as readonly string[]).includes(field)) throw invalid(`meta.${name}.${field} is not a registry field.`);
    if (typeof value !== 'string' || value.length > MAX_FIELD) throw invalid(`meta.${name}.${field} must be a string of at most ${MAX_FIELD} characters.`);
    out[field as RegistryField] = value.trim();
  }
  return out;
}

/** Throws on a bad description or account list before anything is written. */
export function validateMeta(meta: unknown, accounts: unknown): void {
  if (meta !== undefined) {
    if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) throw invalid('meta must be an object {NAME: {...}}.');
    for (const [name, value] of Object.entries(meta)) clean(name, value);
  }
  if (accounts !== undefined) {
    if (!Array.isArray(accounts)) throw invalid('cloudflare_accounts must be a list.');
    for (const a of accounts as Record<string, unknown>[]) {
      if (!/^[0-9a-f]{32}$/.test(String(a?.account_id ?? '').trim())) throw invalid('account_id must be the 32-character Cloudflare account id.');
    }
  }
}

/** Stores descriptions for names of a kit; only the fields given change. Returns the names saved. */
export async function saveKeyMeta(ctx: Ctx, projectId: string, meta: Record<string, unknown>, now = Date.now()): Promise<string[]> {
  if (!trustedKitActor(ctx)) throw forbidden('Only the owner, the iMac or a cloud session may describe kit keys.');
  const at = new Date(now).toISOString();
  const names = Object.keys(meta);
  for (const name of names) {
    const fields = clean(name, meta[name]);
    const given = Object.keys(fields) as RegistryField[];
    if (given.length === 0) continue;
    const sets = given.map((f) => `${f} = excluded.${f}`).join(', ');
    await ctx.env.DB.prepare(
      `INSERT INTO kit_key_registry (project_id, name, ${given.join(', ')}, updated_at, updated_by)
       VALUES (?, ?, ${given.map(() => '?').join(', ')}, ?, ?)
       ON CONFLICT(project_id, name) DO UPDATE SET ${sets}, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).bind(projectId, name, ...given.map((f) => fields[f] ?? ''), at, ctx.actor.id).run();
  }
  return names;
}

/** Drops the descriptions of names no longer in the kit. */
export async function dropKeyMeta(env: Env, projectId: string, names: string[]): Promise<void> {
  for (const name of names) await env.DB.prepare('DELETE FROM kit_key_registry WHERE project_id = ? AND name = ?').bind(projectId, name).run();
}

/** Names of the kit with no description or lacking a required field (never values). */
export async function undescribed(env: Env, projectId: string, kitNames: string[]): Promise<string[]> {
  const { results } = await env.DB.prepare('SELECT * FROM kit_key_registry WHERE project_id = ?').bind(projectId).all<Record<string, string>>();
  const rows = new Map(results.map((r) => [r.name, r]));
  return kitNames.filter((n) => {
    const row = rows.get(n);
    return !row || REQUIRED_FIELDS.some((f) => !row[f]);
  });
}

const like = (term: string): string => `%${term.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * find_key(term): keys whose name or description mention the term (case-insensitive, spaces match underscores), with
 * the registry text, expiry and the last probe result of the daily sweep. Keys without a description still match by name.
 */
export async function findKey(ctx: Ctx, term: string, projectId = ''): Promise<{ term: string; keys: KeyRecord[]; cloudflare_accounts: unknown[] }> {
  if (!trustedKitActor(ctx)) throw forbidden('Only the owner, the iMac or a cloud session may look up kit keys.');
  const needle = term.trim();
  if (needle.length < 2) throw invalid('find_key needs a term of at least 2 characters.');
  const pat = like(needle);
  const alt = like(needle.replace(/\s+/g, '_'));
  const text = REGISTRY_FIELDS.map((f) => `LOWER(COALESCE(r.${f}, '')) LIKE ?1 ESCAPE '\\'`).join(' OR ');
  const { results } = await ctx.env.DB.prepare(
    `SELECT m.project_id, m.name, m.expires_at, m.last_checked_at, m.last_status,
            COALESCE(r.provider,'') provider, COALESCE(r.account_id,'') account_id, COALESCE(r.resource,'') resource,
            COALESCE(r.purpose,'') purpose, COALESCE(r.scope,'') scope, COALESCE(r.used_by,'') used_by,
            COALESCE(r.used_where,'') used_where, COALESCE(r.check_how,'') check_how, COALESCE(r.issued_by,'') issued_by
     FROM kit_key_meta m LEFT JOIN kit_key_registry r ON r.project_id = m.project_id AND r.name = m.name
     WHERE (?2 = '' OR m.project_id = ?2)
       AND (LOWER(m.name) LIKE ?1 ESCAPE '\\' OR LOWER(m.name) LIKE ?3 ESCAPE '\\' OR ${text})
     ORDER BY m.project_id, m.name LIMIT 50`,
  ).bind(pat, projectId, alt).all<KeyRecord>();
  return { term: needle, keys: results, cloudflare_accounts: await cloudflareAccounts(ctx.env) };
}

export async function cloudflareAccounts(env: Env): Promise<unknown[]> {
  const { results } = await env.DB.prepare('SELECT account_id, label, roles, note FROM cf_accounts ORDER BY label').all();
  return results;
}

export async function saveCloudflareAccounts(ctx: Ctx, accounts: unknown, now = Date.now()): Promise<number> {
  if (!trustedKitActor(ctx)) throw forbidden('Only the owner, the iMac or a cloud session may edit the Cloudflare account list.');
  if (!Array.isArray(accounts)) throw invalid('cloudflare_accounts must be a list of {account_id, label, roles, note}.');
  const at = new Date(now).toISOString();
  for (const a of accounts as Record<string, unknown>[]) {
    const id = String(a.account_id ?? '').trim();
    if (!/^[0-9a-f]{32}$/.test(id)) throw invalid('account_id must be the 32-character Cloudflare account id.');
    await ctx.env.DB.prepare(
      `INSERT INTO cf_accounts (account_id, label, roles, note, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET label = excluded.label, roles = excluded.roles, note = excluded.note, updated_at = excluded.updated_at`,
    ).bind(id, String(a.label ?? '').slice(0, MAX_FIELD), String(a.roles ?? '').slice(0, MAX_FIELD), String(a.note ?? '').slice(0, MAX_FIELD), at).run();
  }
  return accounts.length;
}
