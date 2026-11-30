/**
 * A minimal OpenBao / Vault client for dl-vault (RT-0653, ADR 0101): AppRole login and KV v2 read / write / delete under
 * the `kv/` mount, and the AppRole secret-id calls the hub's rotation needs (RT-0668). It never logs a token, a secret id
 * or a secret value; errors carry the path and the HTTP status only. Only createSecretId returns a secret id, to its caller.
 */

export type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** The global fetch, called unbound: workerd rejects fetch run with another `this` (RT-0629). */
const plainFetch: Fetcher = (input, init) => fetch(input, init);

/** Vault answered with a status the caller did not expect (403 denied, 5xx, ...). */
export class VaultError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'VaultError';
  }
}

export interface VaultLogin { token: string; ttlMs: number }

/** A secret id just issued: the id itself (handle with care), its accessor and its TTL in seconds (0 = never expires). */
export interface NewSecretId { secretId: string; accessor: string; ttlSeconds: number }

/** What Vault holds about one secret id: its accessor and, in epoch ms, when it expires (null: never) and was created. */
export interface SecretIdInfo { accessor: string; expiresMs: number | null; createdMs: number | null }

/** Per-call deadline. A session's cloud_secrets waits at most two of these (four on the 403 re-login path) before D1. */
export const VAULT_TIMEOUT_MS = 3_000;

/** The answer's JSON; a garbled body is reported by path and status only (it may hold kit values). */
async function jsonOf<T>(res: Response, what: string): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new VaultError(`${what}: bad JSON`, res.status);
  }
}
const KV_PATH = /^[a-z0-9][a-z0-9/_-]*$/;
const ROLE_NAME = /^[a-z0-9-]{1,64}$/;

/** RFC3339 time in epoch ms; Vault's zero time ("0001-01-01T00:00:00Z", no expiry) and anything unreadable give null. */
function timeOf(value: unknown): number | null {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

interface SecretIdData { secret_id_accessor?: string; expiration_time?: string; creation_time?: string }

export class VaultClient {
  private readonly base: string;

  constructor(addr: string, private readonly fetcher: Fetcher = plainFetch) {
    this.base = addr.replace(/\/+$/, '');
  }

  private async send(path: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetcher(`${this.base}/v1/${path}`, { ...init, signal: AbortSignal.timeout(VAULT_TIMEOUT_MS) });
    } catch (error) {
      throw new VaultError(`vault ${path}: ${error instanceof Error ? error.name : 'network error'}`, 0);
    }
  }

  /** AppRole login; the token's TTL comes from the answer's lease_duration. */
  async login(roleId: string, secretId: string): Promise<VaultLogin> {
    const res = await this.send('auth/approle/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role_id: roleId, secret_id: secretId }),
    });
    if (!res.ok) throw new VaultError(`vault approle login: HTTP ${res.status}`, res.status);
    const body = await jsonOf<{ auth?: { client_token?: string; lease_duration?: number } }>(res, 'vault approle login');
    const token = body.auth?.client_token;
    if (!token) throw new VaultError('vault approle login: no client_token in the answer', res.status);
    return { token, ttlMs: Math.max(0, Number(body.auth?.lease_duration ?? 0)) * 1000 };
  }

  /** KV v2 read of `kv/data/<path>`: the secret's data, or null when it does not exist (404). */
  async read(token: string, path: string): Promise<Record<string, string> | null> {
    checkPath(path);
    const res = await this.send(`kv/data/${path}`, { method: 'GET', headers: { 'X-Vault-Token': token } });
    if (res.status === 404) return null;
    if (!res.ok) throw new VaultError(`vault read kv/${path}: HTTP ${res.status}`, res.status);
    const body = await jsonOf<{ data?: { data?: Record<string, unknown> } }>(res, `vault read kv/${path}`);
    return Object.fromEntries(Object.entries(body.data?.data ?? {}).map(([k, v]) => [k, String(v)]));
  }

  /** KV v2 write of `kv/data/<path>` (a new version); returns the version number. */
  async write(token: string, path: string, data: Record<string, string>): Promise<number> {
    checkPath(path);
    const res = await this.send(`kv/data/${path}`, {
      method: 'POST', headers: { 'X-Vault-Token': token, 'content-type': 'application/json' }, body: JSON.stringify({ data }),
    });
    if (!res.ok) throw new VaultError(`vault write kv/${path}: HTTP ${res.status}`, res.status);
    const body = await jsonOf<{ data?: { version?: number } }>(res, `vault write kv/${path}`);
    return Number(body.data?.version ?? 0);
  }

  /** POST to `auth/approle/role/<role>/<rest>` with a JSON body; the role name is checked before anything is sent. */
  private async approle(token: string, role: string, rest: string, body: Record<string, unknown>): Promise<{ res: Response; path: string }> {
    if (!ROLE_NAME.test(role)) throw new VaultError(`vault: bad approle role ${JSON.stringify(role)}`, -1);
    const path = `auth/approle/role/${role}/${rest}`;
    const res = await this.send(path, {
      method: 'POST', headers: { 'X-Vault-Token': token, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { res, path };
  }

  /** Issues a new secret id for an AppRole role; `metadata` is stored with it (Vault takes it as a JSON string). */
  async createSecretId(token: string, role: string, metadata?: Record<string, string>): Promise<NewSecretId> {
    const { res, path } = await this.approle(token, role, 'secret-id', metadata ? { metadata: JSON.stringify(metadata) } : {});
    if (!res.ok) throw new VaultError(`vault ${path}: HTTP ${res.status}`, res.status);
    const body = await jsonOf<{ data?: { secret_id?: string; secret_id_accessor?: string; secret_id_ttl?: number } }>(res, `vault ${path}`);
    const secretId = body.data?.secret_id;
    const accessor = body.data?.secret_id_accessor;
    if (!secretId || !accessor) throw new VaultError(`vault ${path}: no secret_id in the answer`, res.status);
    return { secretId, accessor, ttlSeconds: Math.max(0, Number(body.data?.secret_id_ttl ?? 0)) };
  }

  /** What Vault holds about a secret id, found by its accessor; null when there is none (204 or 404). */
  async lookupAccessor(token: string, role: string, accessor: string): Promise<SecretIdInfo | null> {
    return this.lookup(token, role, 'secret-id-accessor/lookup', { secret_id_accessor: accessor }, accessor);
  }

  /** What Vault holds about a secret id, found by the id itself; null when there is none (204 or 404). */
  async lookupSecretId(token: string, role: string, secretId: string): Promise<SecretIdInfo | null> {
    return this.lookup(token, role, 'secret-id/lookup', { secret_id: secretId }, '');
  }

  private async lookup(token: string, role: string, rest: string, body: Record<string, string>, accessor: string): Promise<SecretIdInfo | null> {
    const { res, path } = await this.approle(token, role, rest, body);
    if (res.status === 204 || res.status === 404) return null;
    if (!res.ok) throw new VaultError(`vault ${path}: HTTP ${res.status}`, res.status);
    const data = (await jsonOf<{ data?: SecretIdData | null }>(res, `vault ${path}`)).data;
    if (!data) return null;
    const found = data.secret_id_accessor || accessor;
    if (!found) throw new VaultError(`vault ${path}: no secret_id_accessor in the answer`, res.status);
    return { accessor: found, expiresMs: timeOf(data.expiration_time), createdMs: timeOf(data.creation_time) };
  }

  /** Destroys a secret id by its accessor (it can no longer log in); tokens issued with it earlier are not revoked here. */
  async destroyAccessor(token: string, role: string, accessor: string): Promise<void> {
    const { res, path } = await this.approle(token, role, 'secret-id-accessor/destroy', { secret_id_accessor: accessor });
    if (!res.ok) throw new VaultError(`vault ${path}: HTTP ${res.status}`, res.status);
  }

  /** Revokes the token itself (`auth/token/revoke-self`), for short-lived tokens the hub no longer needs. */
  async revokeSelf(token: string): Promise<void> {
    const res = await this.send('auth/token/revoke-self', { method: 'POST', headers: { 'X-Vault-Token': token } });
    if (!res.ok) throw new VaultError(`vault auth/token/revoke-self: HTTP ${res.status}`, res.status);
  }

  /** KV v2 delete of `kv/metadata/<path>`: every version and the metadata. A path already gone (404) counts as done. */
  async remove(token: string, path: string): Promise<void> {
    checkPath(path);
    const res = await this.send(`kv/metadata/${path}`, { method: 'DELETE', headers: { 'X-Vault-Token': token } });
    if (res.ok || res.status === 404) return;
    throw new VaultError(`vault delete kv/metadata/${path}: HTTP ${res.status}`, res.status);
  }
}

function checkPath(path: string): void {
  if (!KV_PATH.test(path) || path.includes('..')) throw new VaultError(`vault: bad kv path ${JSON.stringify(path)}`, -1);
}
