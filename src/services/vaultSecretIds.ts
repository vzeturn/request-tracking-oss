import { AppError, type Env } from '../env';
import { openToken, sealToken } from './opsVault';
import { VaultError, type NewSecretId } from './vaultClient';

/**
 * Where the hub keeps the secret ids it rotates (RT-0668, ADR 0101 amendment): D1 table `vault_secret_ids`, sealed under
 * OPS_VAULT_KEY with associated data `vault-secret-id:<role>` and preferred over the Worker secrets, and the lease that
 * lets one changing rotation pass run at a time. Nothing here logs or returns an id except secretIdFor, to its caller.
 */

export type HubRole = 'hub-ai' | 'hub-kit-writer';
/** One changing pass at a time: the lease a pass takes, cron or tool, and frees when done. */
export const LEASE_MS = 10 * 60_000;
const LEASE_KEY = 'vault_rotation_lease';
const sealAad = (role: HubRole): string => `vault-secret-id:${role}`;

/**
 * The secret id the hub logs in with for a role: the rotated one in D1 when there is a row, else the Worker secret.
 * `source` is `env` or `d1:<accessor>`, so a cached token says which id it came from; `accessor` is the row's (null: env).
 */
export async function secretIdFor(env: Env, role: HubRole): Promise<{ secretId: string; source: string; accessor: string | null }> {
  const row = await env.DB.prepare('SELECT cipher, accessor FROM vault_secret_ids WHERE role = ?').bind(role)
    .first<{ cipher: string; accessor: string }>();
  if (row) return { secretId: await openToken(env, sealAad(role), row.cipher), source: `d1:${row.accessor}`, accessor: row.accessor };
  const fromEnv = role === 'hub-ai' ? env.VAULT_HUB_AI_SECRET_ID : env.VAULT_KIT_WRITER_SECRET_ID;
  return { secretId: String(fromEnv ?? '').trim(), source: 'env', accessor: null };
}

/**
 * A failed store of a new id. `landed` false: the new id is stored nowhere the hub uses it (the caller destroys it);
 * null: it cannot be told (the caller keeps it and names it for a manual check).
 */
export class StoreError extends Error {
  constructor(readonly step: 'mirror' | 'store', readonly status: number, readonly landed: false | null) {
    super(`vault secret id ${step} failed`);
  }
}

/** The HTTP or app status of an error, 0 for anything else; never its message. */
export const errorStatus = (error: unknown): number =>
  error instanceof StoreError || error instanceof VaultError || error instanceof AppError ? error.status : 0;

/**
 * Stores a hub role's new id in D1, only over the row the current id came from (`expected` accessor; null = no row, the
 * Worker secret): a row changed meanwhile by another pass is not overwritten (409, not landed). A lost answer is
 * checked once by reading the row back.
 */
export async function storeSecretIdRow(env: Env, role: HubRole, created: NewSecretId, expected: string | null, now: number): Promise<void> {
  let cipher: string;
  try {
    cipher = await sealToken(env, sealAad(role), created.secretId);
  } catch (error) {
    throw new StoreError('store', errorStatus(error), false);
  }
  const values = [cipher, created.accessor, new Date(now).toISOString(), created.ttlSeconds ? new Date(now + created.ttlSeconds * 1000).toISOString() : null];
  const statement = expected === null
    ? env.DB.prepare(`INSERT INTO vault_secret_ids (cipher, accessor, created_at, expires_at, role) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (role) DO NOTHING`).bind(...values, role)
    : env.DB.prepare('UPDATE vault_secret_ids SET cipher = ?, accessor = ?, created_at = ?, expires_at = ? WHERE role = ? AND accessor = ?')
      .bind(...values, role, expected);
  let changes: number;
  try {
    changes = (await statement.run()).meta?.changes ?? 0;
  } catch (error) {
    let landed: boolean | null;
    try {
      const row = await env.DB.prepare('SELECT accessor FROM vault_secret_ids WHERE role = ?').bind(role).first<{ accessor: string }>();
      landed = row?.accessor === created.accessor;
    } catch (recheck) {
      console.warn(JSON.stringify({ event: 'vault_rotation_store_recheck_failed', role, error: recheck instanceof Error ? recheck.name : 'unknown' }));
      landed = null;
    }
    if (landed) return;
    throw new StoreError('store', errorStatus(error), landed === false ? false : null);
  }
  if (changes === 0) {
    console.warn(JSON.stringify({ event: 'vault_rotation_store_conflict', role }));
    throw new StoreError('store', 409, false);
  }
}

/** Takes the rotation lease until now + LEASE_MS (conditional: only when free or expired); null when another pass holds it. */
export async function takeRotationLease(env: Env, now: number): Promise<string | null> {
  const value = `${now + LEASE_MS}:${crypto.randomUUID()}`;
  const result = await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE CAST(settings.value AS INTEGER) <= ?`,
  ).bind(LEASE_KEY, value, new Date(now).toISOString(), now).run();
  return (result.meta?.changes ?? 0) > 0 ? value : null;
}

/** Frees the lease this pass took; a failure is logged (the lease runs out by itself after LEASE_MS). */
export async function releaseRotationLease(env: Env, value: string): Promise<void> {
  try {
    await env.DB.prepare('DELETE FROM settings WHERE key = ? AND value = ?').bind(LEASE_KEY, value).run();
  } catch (error) {
    console.warn(JSON.stringify({ event: 'vault_rotation_lease_release_failed', error: error instanceof Error ? error.name : 'unknown' }));
  }
}
