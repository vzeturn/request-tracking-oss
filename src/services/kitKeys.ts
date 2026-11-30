import { AppError, forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { effectiveKit, logKit, sessionView } from './cloudPass';

/**
 * Kit keys (RT-0479). A cloud pass (ADR 0044) covers sessions the hub dispatches for one request. An interactive cloud
 * session in a shared Claude environment (the designer building the Design Hub) has no request, so it reads its
 * project's kit with a kit key instead: `kk_<id>_<secret>`, one project, no expiry, revocable, every read logged as
 * actor "kitkey:<label>". Only the SHA-256 of the secret is stored; the full key is shown once, at issue.
 */

const ID = /^[a-z0-9]{8}$/;
const LABEL = /^[a-z0-9][a-z0-9-]{1,39}$/;
const TOKEN = /^kk_([a-z0-9]{8})_([0-9a-f]{64})$/;

export interface KitKey { id: string; project_id: string; label: string; created_by: string; created_at: string; revoked_at: string | null; last_used_at: string | null }

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (text: string): Promise<string> =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
const ownerOrImac = (ctx: Ctx): void => {
  if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Only the owner or the iMac may manage kit keys.');
};

/** Issue a key for one project's kit; the returned token is never shown again. */
export async function issueKitKey(ctx: Ctx, projectId: string, label: string, now = Date.now()): Promise<{ token: string; key: KitKey }> {
  ownerOrImac(ctx);
  if (!LABEL.test(label)) throw invalid('label: 2-40 chars, a-z 0-9 and dashes (who or what holds the key).');
  const project = await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first();
  if (!project) throw invalid(`Unknown project ${projectId}.`);
  const id = hex(crypto.getRandomValues(new Uint8Array(4)));
  const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
  const at = new Date(now).toISOString();
  await ctx.env.DB.prepare(
    'INSERT INTO kit_keys (id, project_id, label, hash, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(id, projectId, label, await sha256(secret), ctx.actor.id, at).run();
  return {
    token: `kk_${id}_${secret}`,
    key: { id, project_id: projectId, label, created_by: ctx.actor.id, created_at: at, revoked_at: null, last_used_at: null },
  };
}

export async function listKitKeys(ctx: Ctx, projectId = ''): Promise<{ keys: KitKey[] }> {
  ownerOrImac(ctx);
  const { results } = await ctx.env.DB.prepare(
    `SELECT id, project_id, label, created_by, created_at, revoked_at, last_used_at FROM kit_keys
      WHERE ?1 = '' OR project_id = ?1 ORDER BY created_at DESC`,
  ).bind(projectId).all<KitKey>();
  return { keys: results };
}

export async function revokeKitKey(ctx: Ctx, id: string, now = Date.now()): Promise<{ revoked: boolean }> {
  ownerOrImac(ctx);
  if (!ID.test(id)) throw invalid('id is the 8-character key id from list.');
  const result = await ctx.env.DB.prepare('UPDATE kit_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(new Date(now).toISOString(), id).run();
  return { revoked: (result.meta?.changes ?? 0) > 0 };
}

/** The kit a bearer kit key opens, or a refusal that does not say which part was wrong. Stamps and logs the read. */
export async function readKitWithKey(env: Env, token: string, now = Date.now()): Promise<{ project_id: string; secrets: Record<string, string> }> {
  const refused = new AppError(401, 'UNAUTHENTICATED', 'Kit key invalid or revoked.');
  const match = TOKEN.exec(token);
  if (!match) throw refused;
  const row = await env.DB.prepare('SELECT project_id, label, hash, revoked_at FROM kit_keys WHERE id = ?').bind(match[1])
    .first<{ project_id: string; label: string; hash: string; revoked_at: string | null }>();
  if (!row || row.revoked_at || row.hash !== await sha256(match[2]!)) throw refused;
  const secrets = sessionView(await effectiveKit(env, row.project_id));
  const at = new Date(now).toISOString();
  await env.DB.prepare('UPDATE kit_keys SET last_used_at = ? WHERE id = ?').bind(at, match[1]).run();
  await logKit(env, row.project_id, 'cloud_read', Object.keys(secrets), `kitkey:${row.label}`, now);
  return { project_id: row.project_id, secrets };
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** The kit as a shell env file (`export NAME='value'`), what /cloud/kit.sh writes to the session's home. */
export function kitAsShell(projectId: string, secrets: Record<string, string>): string {
  const lines = Object.entries(secrets).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => `export ${name}=${shellQuote(value)}`);
  return [`# RT cloud kit of ${projectId} (RT-0479). Secret: never print, commit or paste these values.`, `export RT_KIT_PROJECT=${shellQuote(projectId)}`, ...lines, ''].join('\n');
}
