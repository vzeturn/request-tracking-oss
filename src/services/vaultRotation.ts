import { forbidden, invalid, type Env } from '../env';
import { mergeKitSecrets, openKit } from './cloudPass';
import type { Ctx } from './context';
import type { Send } from './fleet';
import {
  hubRoleId, IMPORTER_KIT_PROJECT, readVaultKit, resetVaultRoleToken, trustedKitActor, vaultConfigured, vaultWritable,
} from './kitVault';
import { vaultReady } from './opsVault';
import { getSetting, setSetting } from './settings';
import { VaultClient, type Fetcher, type NewSecretId, type SecretIdInfo } from './vaultClient';
import {
  errorStatus, releaseRotationLease, secretIdFor, storeSecretIdRow, StoreError, takeRotationLease, type HubRole,
} from './vaultSecretIds';

export { LEASE_MS, secretIdFor, type HubRole } from './vaultSecretIds';

/**
 * Secret-id rotation of the hub's own dl-vault AppRoles (RT-0668, ADR 0101 amendment). Once a Vietnam day the hub logs in
 * as `hub-admin` (ids in the request-tracking kit) and looks up the secret id it uses for `hub-ai` (90-day TTL),
 * `hub-kit-writer` (no TTL) and `hub-admin` itself (365 days). One that expires within ROTATE_BEFORE_DAYS, or has no expiry
 * and is older than MAX_AGE_DAYS, is replaced: a new id is created, a login with it must succeed, it is stored, and only
 * then is the old one destroyed. A Worker cannot change its own Worker secrets, so the hub roles' new ids are mirrored
 * into the request-tracking kit (Vault first, the recovery copy) and then kept in D1 (`vault_secret_ids`, sealed under
 * OPS_VAULT_KEY), which is preferred over the Worker secrets; hub-admin's goes back into that kit only. One changing pass
 * runs at a time (a 10-minute lease shared by the cron job and the MCP tool). A failure leaves the old id in use, is
 * logged (`vault_rotation_failed`) and calls the owner once a day per role and kind; nothing is thrown out of the cron
 * job. Logs, reports, alerts and errors carry roles, steps, statuses and accessor prefixes only, never an id or a token.
 */

export type RotationRole = HubRole | 'hub-admin';
export const ROTATION_ROLES: readonly RotationRole[] = ['hub-ai', 'hub-kit-writer', 'hub-admin'];
/**
 * A secret id expiring within this many days is rotated. RT-1639: dl-vault has no max_lease_ttl in its config, so OpenBao
 * caps every secret id at its 32-day default whatever the role asks for; a 30-day window would rotate them almost daily.
 */
export const ROTATE_BEFORE_DAYS = 10;
/** A secret id without expiry (hub-kit-writer) older than this many days is rotated. */
export const MAX_AGE_DAYS = 180;
/** Kit actor of the secret ids written into the request-tracking kit by the rotation. */
export const ROTATION_ACTOR = 'agent:hub-rotation';
/** The request-tracking kit name holding each role's live secret id (hub-admin's own; a recovery copy for the others). */
export const KIT_SECRET_NAMES: Record<RotationRole, string> = {
  'hub-ai': 'VAULT_HUB_AI_SECRET_ID', 'hub-kit-writer': 'VAULT_KIT_WRITER_SECRET_ID', 'hub-admin': 'VAULT_HUB_ADMIN_SECRET_ID',
};
const ADMIN_ROLE_NAME = 'VAULT_HUB_ADMIN_ROLE_ID';
const DAY_KEY = 'vault_rotation_day';
const DAY_MS = 86_400_000;
const vnDay = (ms: number): string => new Date(ms + 7 * 3_600_000).toISOString().slice(0, 10);
const prefixOf = (accessor: string | undefined): string => (accessor ?? '').slice(0, 8);

export type RotationStep = 'admin_creds' | 'admin_login' | 'lookup' | 'create' | 'verify_login' | 'mirror' | 'store' | 'destroy_old' | 'unexpected';
export interface RotationCheck {
  role: RotationRole;
  /** Whole days until the checked secret id expires; null when it never does. */
  days_left: number | null;
  /** The id is due for rotation (or forced). */
  due: boolean;
  rotated: boolean;
  /** First 8 characters of the checked id's accessor (never the id). */
  accessor_prefix: string;
  /** First 8 characters of the new id's accessor, when rotated. */
  new_accessor_prefix?: string;
}
export interface RotationReport {
  dry_run: boolean;
  skipped?: 'not_due' | 'not_configured' | 'no_admin_creds' | 'busy'; // busy: another changing pass holds the lease
  checked: RotationCheck[];
  /** 'all': the pass itself failed before any role (e.g. D1 unreadable). */
  failed: Array<{ role: RotationRole | 'all'; step: RotationStep }>;
}

interface RotationOptions { dryRun: boolean; force?: RotationRole | null; fetcher?: Fetcher; send?: Send | null }

/** A step that failed, with the HTTP (or app) status only: the cause's message may not be logged. */
class StepError extends Error {
  constructor(readonly step: RotationStep, readonly status: number) {
    super(`vault rotation failed at ${step}`);
  }
}

const statusOf = (error: unknown): number => (error instanceof StepError ? error.status : errorStatus(error));
const stepOf = (error: unknown): RotationStep => (error instanceof StepError || error instanceof StoreError ? error.step : 'unexpected');

async function attempt<T>(step: RotationStep, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new StepError(step, statusOf(error));
  }
}

/** Why an id is due: expiring within ROTATE_BEFORE_DAYS, or without expiry and older than MAX_AGE_DAYS; null = not due. */
export function dueReason(info: SecretIdInfo, now: number): 'expiring' | 'max_age' | null {
  if (info.expiresMs !== null) return info.expiresMs - now < ROTATE_BEFORE_DAYS * DAY_MS ? 'expiring' : null;
  return info.createdMs !== null && now - info.createdMs > MAX_AGE_DAYS * DAY_MS ? 'max_age' : null;
}

const daysLeft = (expiresMs: number | null, now: number): number | null =>
  expiresMs === null ? null : Math.floor((expiresMs - now) / DAY_MS);

/** Who holds a role's secret id: how to read the current one and where a new one is stored. */
interface Holder { role: RotationRole; roleId: string; current: () => Promise<string>; store: (created: NewSecretId) => Promise<void> }

interface Run { env: Env; now: number; client: VaultClient; adminToken: string; opts: RotationOptions; report: RotationReport }

/** Calls the owner about a role and kind at most once per Vietnam day; a failed call is logged, never thrown. */
async function alertOwner(run: Run, role: RotationRole, kind: 'failed' | 'destroy_old' | 'mirror', text: string): Promise<void> {
  const send = run.opts.send;
  if (!send) return;
  try {
    if (!(await setSetting(run.env, `vault_rotation_alert:${kind}:${role}`, vnDay(run.now), new Date(run.now).toISOString()))) return;
    await send(text, true);
  } catch (error) {
    console.error(JSON.stringify({ event: 'vault_rotation_alert_failed', role, kind, error: error instanceof Error ? error.name : 'unknown' }));
  }
}

async function recordFailure(run: Run, role: RotationRole, step: RotationStep, status: number): Promise<void> {
  console.error(JSON.stringify({ event: 'vault_rotation_failed', role, step, status }));
  run.report.failed.push({ role, step });
  await alertOwner(run, role, 'failed',
    `🔐 Xoay vòng secret-id Vault của ${role} lỗi ở bước ${step} (mã ${status}). Hub vẫn dùng secret-id cũ. ` +
    `Xem log vault_rotation_failed rồi chạy lại bằng vault_rotation_status (force_role=${role}, dry_run=false).`);
}

/** Best effort: drops a token or a new secret id the hub no longer needs; a failure is logged. */
async function bestEffort(event: string, role: RotationRole, work: () => Promise<void>, accessor = ''): Promise<void> {
  await work().catch((error: unknown) => {
    console.warn(JSON.stringify({ event, role, ...(accessor ? { accessor_prefix: prefixOf(accessor) } : {}), status: statusOf(error) }));
  });
}

async function checkRole(run: Run, holder: Holder): Promise<void> {
  const { client, adminToken, now, opts, report } = run;
  const role = holder.role;
  try {
    const current = await attempt('lookup', holder.current);
    const info = await attempt('lookup', () => client.lookupSecretId(adminToken, role, current));
    const forced = opts.force === role;
    // The id the hub uses is unknown to Vault: report it; only a forced run issues a fresh one.
    if (!info && !forced) throw new StepError('lookup', 404);
    const reason = forced ? 'forced' : dueReason(info!, now);
    const check: RotationCheck = {
      role, days_left: daysLeft(info?.expiresMs ?? null, now), due: reason !== null, rotated: false, accessor_prefix: prefixOf(info?.accessor),
    };
    report.checked.push(check);
    if (!reason || opts.dryRun) return;

    const created = await attempt('create', () => client.createSecretId(adminToken, role, { by: 'rt-hub', reason }));
    const discard = (): Promise<void> => bestEffort('vault_rotation_cleanup_failed', role, () => client.destroyAccessor(adminToken, role, created.accessor), created.accessor);
    try {
      const verified = await attempt('verify_login', () => client.login(holder.roleId, created.secretId));
      await bestEffort('vault_token_revoke_failed', role, () => client.revokeSelf(verified.token));
    } catch (error) {
      await discard(); // a new id that cannot log in is of no use; the old one stays
      throw error;
    }
    try {
      await holder.store(created);
    } catch (error) {
      if (error instanceof StoreError && error.landed === false) {
        await discard();
      } else {
        // The store may have landed (a lost answer): the new id is kept and named for a manual check.
        console.warn(JSON.stringify({ event: 'vault_rotation_new_id_kept', role, accessor_prefix: prefixOf(created.accessor) }));
      }
      throw error instanceof StepError || error instanceof StoreError ? error : new StepError('store', statusOf(error));
    }
    check.rotated = true;
    check.new_accessor_prefix = prefixOf(created.accessor);
    console.info(JSON.stringify({
      event: 'vault_secret_id_rotated', role, reason, old_accessor_prefix: check.accessor_prefix, new_accessor_prefix: check.new_accessor_prefix,
      new_ttl_days: created.ttlSeconds ? Math.floor(created.ttlSeconds / 86_400) : null,
    }));
    if (!info) return;
    try {
      await client.destroyAccessor(adminToken, role, info.accessor);
    } catch (error) {
      // The new id is already in use: keep going, but the old one stays valid until someone destroys it.
      const status = statusOf(error);
      console.warn(JSON.stringify({ event: 'vault_rotation_destroy_failed', role, accessor_prefix: check.accessor_prefix, status }));
      report.failed.push({ role, step: 'destroy_old' });
      await alertOwner(run, role, 'destroy_old',
        `🔐 Đã xoay secret-id Vault của ${role} nhưng chưa huỷ được secret-id cũ (accessor ${check.accessor_prefix}…, mã ${status}). ` +
        'Secret-id cũ vẫn đăng nhập được tới khi hết hạn: cần huỷ tay trên dl-vault.');
    }
  } catch (error) {
    await recordFailure(run, role, stepOf(error), statusOf(error));
  }
}

/**
 * Whether the request-tracking kit holds `value` under `name`: the kit as served, else the raw Vault copy (its D1 index
 * may lag after a failed merge); null when neither can be read.
 */
async function kitHolds(env: Env, name: string, value: string): Promise<boolean | null> {
  try {
    return (await openKit(env, IMPORTER_KIT_PROJECT))[name] === value;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'vault_rotation_kit_readback_fallback', status: errorStatus(error) }));
  }
  try {
    return (await readVaultKit(env, IMPORTER_KIT_PROJECT))?.[name] === value;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'vault_rotation_kit_readback_failed', status: errorStatus(error) }));
    return null;
  }
}

/**
 * Writes a new id into the request-tracking kit (Vault first). mergeKitSecrets may fail after its Vault write landed (D1
 * index or kit log): then the kit read back decides. Landed: logged, noted in the report and alerted, and the rotation
 * goes on. Otherwise a StoreError: not landed (false) or cannot tell (null).
 */
async function writeToKit(run: Run, role: RotationRole, step: 'mirror' | 'store', value: string): Promise<void> {
  const name = KIT_SECRET_NAMES[role];
  try {
    await mergeKitSecrets(run.env, IMPORTER_KIT_PROJECT, { [name]: value }, ROTATION_ACTOR, run.now);
    return;
  } catch (error) {
    const status = errorStatus(error);
    const holds = await kitHolds(run.env, name, value);
    if (holds !== true) throw new StoreError(step, status, holds);
    console.warn(JSON.stringify({ event: 'vault_rotation_kit_error_after_write', role, step, status }));
    run.report.failed.push({ role, step });
    await alertOwner(run, role, 'mirror',
      `🔐 Đã ghi secret-id mới của ${role} vào kit request-tracking nhưng bước sau báo lỗi (mã ${status}). ` +
      'Chỉ mục kit có thể lệch: nếu kit request-tracking báo KIT_UNAVAILABLE, set_cloud_kit thay cả kit để chữa.');
  }
}

function hubHolder(run: Run, role: HubRole): Holder {
  const { env, now } = run;
  const name = KIT_SECRET_NAMES[role];
  let expected: string | null = null;
  // Puts the id the hub still uses back into the kit copy, so it never names an id about to be destroyed (best effort).
  const restoreLive = (): Promise<void> => bestEffort('vault_rotation_mirror_restore_failed', role, async () => {
    const live = (await secretIdFor(env, role)).secretId;
    if (live) await mergeKitSecrets(env, IMPORTER_KIT_PROJECT, { [name]: live }, ROTATION_ACTOR, now);
  });
  return {
    role,
    roleId: hubRoleId(env, role),
    current: async () => {
      const found = await secretIdFor(env, role);
      expected = found.accessor;
      return found.secretId;
    },
    store: async (created) => {
      // The recovery copy first (Vault first): D1 never holds the only copy of a live id.
      try {
        await writeToKit(run, role, 'mirror', created.secretId);
        await storeSecretIdRow(env, role, created, expected, now);
      } catch (error) {
        if (error instanceof StoreError && error.landed === false) await restoreLive();
        throw error;
      }
      resetVaultRoleToken(role);
    },
  };
}

/**
 * Checks (and unless dry run, rotates) the hub's secret ids. `force` rotates that role whatever its expiry. A changing
 * pass needs the lease, else it is skipped as busy. Never throws for a role: every failure is in `failed`, logged and,
 * with `send`, alerted.
 */
export async function checkVaultSecretIds(env: Env, now: number, opts: RotationOptions): Promise<RotationReport> {
  const report: RotationReport = { dry_run: opts.dryRun, checked: [], failed: [] };
  if (!vaultConfigured(env) || !vaultReady(env)) {
    console.warn(JSON.stringify({ event: 'vault_rotation_skipped', reason: 'not_configured', vault: vaultConfigured(env), ops_vault_key: vaultReady(env) }));
    return { ...report, skipped: 'not_configured' };
  }
  const lease = opts.dryRun ? null : await takeRotationLease(env, now);
  if (!opts.dryRun && !lease) {
    console.warn(JSON.stringify({ event: 'vault_rotation_skipped', reason: 'busy' }));
    return { ...report, skipped: 'busy' };
  }
  const run: Run = { env, now, client: new VaultClient(String(env.VAULT_ADDR), opts.fetcher), adminToken: '', opts, report };
  try {
    return await checkAll(run);
  } finally {
    if (run.adminToken) await bestEffort('vault_token_revoke_failed', 'hub-admin', () => run.client.revokeSelf(run.adminToken));
    if (lease) await releaseRotationLease(env, lease);
  }
}

async function checkAll(run: Run): Promise<RotationReport> {
  const { env, opts, report } = run;
  let admin: { roleId: string; secretId: string };
  try {
    const kit = await openKit(env, IMPORTER_KIT_PROJECT);
    admin = { roleId: kit[ADMIN_ROLE_NAME]?.trim() ?? '', secretId: kit[KIT_SECRET_NAMES['hub-admin']]?.trim() ?? '' };
  } catch (error) {
    await recordFailure(run, 'hub-admin', 'admin_creds', statusOf(error));
    return report;
  }
  if (!admin.roleId || !admin.secretId) {
    console.warn(JSON.stringify({ event: 'vault_rotation_skipped', reason: 'no_admin_creds', project_id: IMPORTER_KIT_PROJECT, names: [ADMIN_ROLE_NAME, KIT_SECRET_NAMES['hub-admin']] }));
    return { ...report, skipped: 'no_admin_creds' };
  }
  try {
    run.adminToken = (await run.client.login(admin.roleId, admin.secretId)).token;
  } catch (error) {
    await recordFailure(run, 'hub-admin', 'admin_login', statusOf(error));
    return report;
  }
  await checkRole(run, hubHolder(run, 'hub-ai'));
  if (vaultWritable(env)) await checkRole(run, hubHolder(run, 'hub-kit-writer'));
  // Last, so the roles above are done with the admin token before its own secret id changes (the token stays valid).
  await checkRole(run, {
    role: 'hub-admin', roleId: admin.roleId, current: async () => admin.secretId,
    store: (created) => writeToKit(run, 'hub-admin', 'store', created.secretId),
  });
  console.info(JSON.stringify({ event: 'vault_rotation', dry_run: opts.dryRun, force: opts.force ?? null, checked: report.checked, failed: report.failed }));
  return report;
}

/** Cron job: once per Vietnam day, check and rotate; never throws (a failure is logged and alerted). */
export async function runVaultRotation(env: Env, now = Date.now(), fetcher?: Fetcher, send: Send | null = null): Promise<RotationReport> {
  try {
    // Claimed atomically first: one rotation pass per Vietnam day, whatever runs in parallel.
    const previous = await getSetting(env, DAY_KEY);
    const at = new Date(now).toISOString();
    if (!(await setSetting(env, DAY_KEY, vnDay(now), at))) return { dry_run: false, skipped: 'not_due', checked: [], failed: [] };
    const report = await checkVaultSecretIds(env, now, { dryRun: false, fetcher, send });
    // A pass started from the MCP tool holds the lease: give the day back so a later tick runs it.
    if (report.skipped === 'busy') await setSetting(env, DAY_KEY, previous, at);
    return report;
  } catch (error) {
    console.error(JSON.stringify({ event: 'vault_rotation_failed', role: 'all', step: 'unexpected', status: statusOf(error) }));
    return { dry_run: false, checked: [], failed: [{ role: 'all', step: 'unexpected' }] };
  }
}

/** force_role of the MCP tool: one of ROTATION_ROLES, or null when not given. */
export function parseRotationRole(value: unknown): RotationRole | null {
  if (value === undefined || value === null || value === '') return null;
  if (!ROTATION_ROLES.includes(value as RotationRole)) throw invalid(`force_role must be one of ${ROTATION_ROLES.join(', ')}.`);
  return value as RotationRole;
}

/**
 * MCP `vault_rotation_status` (owner, iMac or a cloud session): the check, and with dry_run=false the rotation of what is
 * due; force_role rotates that role now. A changing run while another holds the lease answers skipped "busy". Returns
 * the report only (accessor prefixes, days left), never an id.
 */
export async function vaultRotationStatus(
  ctx: Ctx, args: { dryRun: boolean; forceRole: RotationRole | null }, fetcher?: Fetcher, now = Date.now(),
): Promise<RotationReport> {
  if (!trustedKitActor(ctx)) throw forbidden('Only the owner, the iMac or a cloud session may check or rotate the hub\'s Vault secret ids.');
  if (!vaultConfigured(ctx.env)) throw forbidden('Vault is not configured on the hub (VAULT_ADDR, VAULT_HUB_AI_ROLE_ID, VAULT_HUB_AI_SECRET_ID).');
  if (args.forceRole === 'hub-kit-writer' && !vaultWritable(ctx.env)) {
    throw invalid('force_role hub-kit-writer needs the writer AppRole on the hub (VAULT_KIT_WRITER_ROLE_ID / VAULT_KIT_WRITER_SECRET_ID).');
  }
  console.info(JSON.stringify({ event: 'vault_rotation_requested', actor: ctx.actor.id, dry_run: args.dryRun, force: args.forceRole }));
  return checkVaultSecretIds(ctx.env, now, { dryRun: args.dryRun, force: args.forceRole, fetcher });
}
