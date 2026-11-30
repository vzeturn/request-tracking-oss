// Machine sync, owner side (ADR 0038): enrol codes, the devices list, approve / reject / revoke, clearing the recovery
// recipient. A new enrol shows up on the web page "Máy" (the Discord enrol card was retired, ADR 0116).
import { publicUrl } from '../deployment';
import { AppError, forbidden, nowIso } from '../env';
import type { Ctx } from './context';
import { audit, isDeviceId, isExpiredPending, normaliseCode, sha256Hex, type DeviceRow } from './sync';

export const CODE_MINUTES = 30;
// No 0/O, 1/I/L: the code is read off a screen.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const assertOwner = (ctx: Ctx): void => { if (ctx.actor.kind !== 'owner') throw forbidden(); };

export interface DeviceDto {
  id: string; name: string; hostname: string; arch: string; os_version: string; fingerprint: string;
  status: DeviceRow['status'] | 'expired'; created_at: string; approved_at: string | null; revoked_at: string | null;
  last_seen_at: string | null; last_ip: string | null; last_sealed: number | null; last_fetched: number | null;
}

export interface DevicesView { devices: DeviceDto[]; recovery_set: boolean; rekey_needed: boolean; latest_version: number | null }

export async function listSyncDevices(ctx: Ctx): Promise<DevicesView> {
  assertOwner(ctx);
  const rows = (await ctx.env.DB.prepare(
    `SELECT d.*,
       (SELECT MAX(version) FROM sync_audit a WHERE a.device_id = d.id AND a.action = 'seal') AS last_sealed,
       (SELECT MAX(version) FROM sync_audit a WHERE a.device_id = d.id AND a.action = 'fetch') AS last_fetched
     FROM sync_devices d ORDER BY d.created_at DESC`,
  ).all<DeviceRow & { last_sealed: number | null; last_fetched: number | null }>()).results;
  const state = await ctx.env.DB.prepare('SELECT recovery_recipient, rekey_needed FROM sync_state WHERE id = 1')
    .first<{ recovery_recipient: string | null; rekey_needed: number }>();
  const latest = await ctx.env.DB.prepare('SELECT MAX(version) AS v FROM sync_vault WHERE complete = 1').first<number | null>('v');
  return {
    devices: rows.map((r) => ({
      id: r.id, name: r.name, hostname: r.hostname, arch: r.arch, os_version: r.os_version, fingerprint: r.fingerprint,
      status: isExpiredPending(r) ? 'expired' : r.status, created_at: r.created_at, approved_at: r.approved_at,
      revoked_at: r.revoked_at, last_seen_at: r.last_seen_at, last_ip: r.last_ip, last_sealed: r.last_sealed, last_fetched: r.last_fetched,
    })),
    recovery_set: Boolean(state?.recovery_recipient),
    rekey_needed: state?.rekey_needed === 1,
    latest_version: latest ?? null,
  };
}

/** A one-time code (shown once, stored hashed) and the one-line command that enrols a blank Mac with it. */
export async function createEnrolCode(ctx: Ctx, ip = ''): Promise<{ code: string; expires_at: string; command: string }> {
  assertOwner(ctx);
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  const raw = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
  const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000).toISOString();
  await ctx.env.DB.prepare('INSERT INTO sync_enrol_codes (code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(normaliseCode(code)), ctx.actor.id, nowIso(), expiresAt).run();
  await audit(ctx.env, { action: 'enrol_code', ip, actor: ctx.actor.id });
  const base = publicUrl(ctx.env);
  return { code, expires_at: expiresAt, command: `curl -fsSL ${base}/sync/bootstrap.sh | bash -s -- ${code}` };
}

type Decision = 'approve' | 'reject' | 'revoke';
const DONE: Record<Decision, string> = { approve: 'đã duyệt', reject: 'đã từ chối', revoke: 'đã thu hồi' };

/**
 * approve: pending (not expired) → approved; reject: pending → rejected; revoke: pending or approved → revoked.
 * Approve and revoke of an approved device change the recipient set, so the vault is marked for re-key.
 */
export async function decideDevice(ctx: Ctx, id: string, decision: Decision, ip = ''): Promise<DeviceDto & { outcome: string }> {
  assertOwner(ctx);
  if (!isDeviceId(id)) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy máy.');
  const { env } = ctx;
  const row = await env.DB.prepare('SELECT * FROM sync_devices WHERE id = ?').bind(id).first<DeviceRow>();
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy máy.');
  const expired = isExpiredPending(row);
  const allowed = decision === 'revoke' ? row.status === 'approved' || row.status === 'pending' : row.status === 'pending' && !expired;
  if (!allowed) {
    const why = expired ? 'Yêu cầu ghi danh đã quá 24 giờ; hãy tạo mã mới và ghi danh lại.' : `Máy đang ở trạng thái ${row.status}.`;
    throw new AppError(409, 'BAD_STATE', `Không thể thực hiện: ${why}`);
  }
  const now = nowIso();
  const who = ctx.actor.id;
  const update = decision === 'approve'
    ? env.DB.prepare("UPDATE sync_devices SET status = 'approved', approved_by = ?, approved_at = ? WHERE id = ? AND status = 'pending'").bind(who, now, id)
    : decision === 'reject'
      ? env.DB.prepare("UPDATE sync_devices SET status = 'rejected', revoked_by = ?, revoked_at = ? WHERE id = ? AND status = 'pending'").bind(who, now, id)
      : env.DB.prepare("UPDATE sync_devices SET status = 'revoked', revoked_by = ?, revoked_at = ? WHERE id = ? AND status IN ('pending', 'approved')").bind(who, now, id);
  const changesSet = decision === 'approve' || (decision === 'revoke' && row.status === 'approved');
  const statements = [update];
  if (changesSet) statements.push(env.DB.prepare('UPDATE sync_state SET rekey_needed = 1 WHERE id = 1'));
  const [result] = await env.DB.batch(statements);
  if (!result || result.meta.changes !== 1) throw new AppError(409, 'BAD_STATE', 'Máy vừa đổi trạng thái; tải lại danh sách.');
  await audit(env, { device_id: id, action: decision, ip, actor: who });
  const view = (await listSyncDevices(ctx)).devices.find((d) => d.id === id)!;
  return { ...view, outcome: `${row.name} (${row.hostname}): ${DONE[decision]}.` };
}

/** Clears the recovery recipient so a device can set a new one (`hubsync recovery init`). */
export async function clearRecovery(ctx: Ctx, ip = ''): Promise<{ recovery_set: false }> {
  assertOwner(ctx);
  await ctx.env.DB.prepare('UPDATE sync_state SET recovery_recipient = NULL, rekey_needed = 1 WHERE id = 1').run();
  await audit(ctx.env, { action: 'recovery_cleared', ip, actor: ctx.actor.id });
  return { recovery_set: false };
}
