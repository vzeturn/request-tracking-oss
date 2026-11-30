// Machine sync, device side (ADR 0038): enrol with a one-time code, read the shared state, fetch and seal vault
// versions. The hub never sees a secret: it stores public age recipients, token hashes and opaque age bundles.
import { AppError, invalid, nowIso, safeEqual, type Env } from '../env';

export const MAX_VAULT_BYTES = 95 * 1024 * 1024;
export const KEEP_VERSIONS = 10;
export const PENDING_HOURS = 24;
export const ENROL_PER_HOUR = 5;
/** A claimed upload that never completed (the Worker died mid-upload) stops blocking new seals after this long. */
const STUCK_UPLOAD_MS = 15 * 60_000;
export const vaultKey = (version: number): string => `sync/vault/${version}.age`;

export type DeviceStatus = 'pending' | 'approved' | 'revoked' | 'rejected';
export interface DeviceRow {
  id: string; machine_id: string; name: string; hostname: string; arch: string; os_version: string;
  age_recipient: string; fingerprint: string; token_hash: string; status: DeviceStatus; created_at: string;
  approved_by: string | null; approved_at: string | null; revoked_by: string | null; revoked_at: string | null;
  last_seen_at: string | null; last_ip: string | null;
}

const AGE_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DEVICE_ID = /^[0-9a-f]{16}$/;

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const randomHex = (bytes: number): string =>
  [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** First 16 hex of sha256(age recipient), grouped `abcd-ef01-2345-6789`: the device and the web page show the same. */
export async function fingerprintOf(recipient: string): Promise<string> {
  return (await sha256Hex(recipient)).slice(0, 16).match(/.{4}/g)!.join('-');
}

/** Codes are read off a screen and typed: case and dashes do not matter. */
export const normaliseCode = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

export const clientIp = (request: Request): string => request.headers.get('CF-Connecting-IP') ?? '';

export async function audit(
  env: Env, entry: { device_id?: string | null; action: string; version?: number | null; ip?: string; actor?: string },
): Promise<void> {
  await env.DB.prepare('INSERT INTO sync_audit (device_id, action, version, ip, actor, at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(entry.device_id ?? null, entry.action, entry.version ?? null, entry.ip ?? '', entry.actor ?? '', nowIso()).run();
}

/** A pending device the owner did not approve within 24 hours can no longer be approved or use any door. */
export const isExpiredPending = (row: Pick<DeviceRow, 'status' | 'created_at'>, now = Date.now()): boolean =>
  row.status === 'pending' && Date.parse(row.created_at) + PENDING_HOURS * 3_600_000 < now;

const unauthenticated = () => new AppError(401, 'UNAUTHENTICATED', 'Thiết bị chưa xác thực hoặc đã bị thu hồi.');

/**
 * `Authorization: Bearer <device_id>.<token>`: the token's sha256 is compared in constant time with the stored hash.
 * Revoked, rejected and expired devices get 401; `approvedOnly` doors give a pending device 403.
 */
export async function deviceAuth(env: Env, request: Request, approvedOnly: boolean): Promise<DeviceRow> {
  const header = request.headers.get('Authorization') ?? '';
  const match = /^Bearer ([0-9a-f]{16})\.(\S{16,200})$/.exec(header);
  if (!match) throw unauthenticated();
  const [, id, token] = match;
  const row = await env.DB.prepare('SELECT * FROM sync_devices WHERE id = ?').bind(id).first<DeviceRow>();
  const hash = await sha256Hex(token!);
  const ip = clientIp(request);
  if (!row || !safeEqual(hash, row.token_hash)) {
    if (row) await audit(env, { device_id: row.id, action: 'auth_failed', ip });
    throw unauthenticated();
  }
  if (row.status === 'revoked' || row.status === 'rejected' || isExpiredPending(row)) {
    await audit(env, { device_id: row.id, action: 'auth_refused', ip });
    throw unauthenticated();
  }
  await env.DB.prepare('UPDATE sync_devices SET last_seen_at = ?, last_ip = ? WHERE id = ?').bind(nowIso(), ip, row.id).run();
  if (approvedOnly && row.status !== 'approved') {
    await audit(env, { device_id: row.id, action: 'refused_pending', ip });
    throw new AppError(403, 'DEVICE_PENDING', 'Thiết bị đang chờ chủ dự án duyệt.');
  }
  return row;
}

const text = (body: Record<string, unknown>, key: string, max: number, fields: Record<string, string>, min = 1): string => {
  const value = typeof body[key] === 'string' ? (body[key] as string).trim() : '';
  if (value.length < min || value.length > max) fields[key] = `Cần ${min}–${max} ký tự.`;
  return value;
};

export interface EnrolResult { device_id: string; status: 'pending'; fingerprint: string }

/**
 * Trades a valid one-time code for a pending device. At most 5 attempts per IP per hour; the code is claimed and the
 * device inserted in one batch, so a code can never enrol two devices.
 */
export async function enrolDevice(env: Env, body: Record<string, unknown>, ip: string): Promise<EnrolResult> {
  const since = new Date(Date.now() - 3_600_000).toISOString();
  const attempts = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM sync_audit WHERE ip = ? AND action IN ('enrol', 'enrol_failed') AND at > ?",
  ).bind(ip, since).first<number>('n');
  if ((attempts ?? 0) >= ENROL_PER_HOUR) {
    await audit(env, { action: 'enrol_limited', ip });
    throw new AppError(429, 'RATE_LIMITED', 'Quá nhiều lần ghi danh từ địa chỉ này. Thử lại sau một giờ.');
  }
  const fields: Record<string, string> = {};
  const code = normaliseCode(typeof body.code === 'string' ? body.code : '');
  const machineId = text(body, 'machine_id', 100, fields);
  const name = text(body, 'name', 60, fields);
  const hostname = text(body, 'hostname', 100, fields);
  const arch = text(body, 'arch', 20, fields);
  const osVersion = text(body, 'os_version', 40, fields, 0);
  const recipient = typeof body.age_recipient === 'string' ? body.age_recipient.trim() : '';
  const tokenHash = typeof body.token_hash === 'string' ? body.token_hash.trim().toLowerCase() : '';
  if (!AGE_RECIPIENT.test(recipient)) fields.age_recipient = 'Không phải age recipient X25519 (age1…).';
  if (!HEX64.test(tokenHash)) fields.token_hash = 'Cần sha256 dạng hex (64 ký tự).';
  if (code.length < 8) fields.code = 'Thiếu mã ghi danh.';
  if (Object.keys(fields).length > 0) {
    await audit(env, { action: 'enrol_failed', ip });
    throw invalid('Thông tin ghi danh không hợp lệ.', fields);
  }

  const id = randomHex(8);
  const now = nowIso();
  const codeHash = await sha256Hex(code);
  const fingerprint = await fingerprintOf(recipient);
  const [claim] = await env.DB.batch([
    env.DB.prepare('UPDATE sync_enrol_codes SET used_at = ?, used_by_device = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?')
      .bind(now, id, codeHash, now),
    env.DB.prepare(
      `INSERT INTO sync_devices (id, machine_id, name, hostname, arch, os_version, age_recipient, fingerprint, token_hash, status, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ? WHERE EXISTS (SELECT 1 FROM sync_enrol_codes WHERE code_hash = ? AND used_by_device = ?)`,
    ).bind(id, machineId, name, hostname, arch, osVersion, recipient, fingerprint, tokenHash, now, codeHash, id),
  ]);
  if (!claim || claim.meta.changes !== 1) {
    await audit(env, { action: 'enrol_failed', ip });
    throw new AppError(401, 'BAD_CODE', 'Mã ghi danh sai, đã dùng hoặc đã hết hạn. Tạo mã mới ở trang Máy.');
  }
  await audit(env, { device_id: id, action: 'enrol', ip });
  return { device_id: id, status: 'pending', fingerprint };
}

interface StateRow { recovery_recipient: string | null; rekey_needed: number }
const syncState = async (env: Env): Promise<StateRow> =>
  (await env.DB.prepare('SELECT recovery_recipient, rekey_needed FROM sync_state WHERE id = 1').first<StateRow>())
  ?? { recovery_recipient: null, rekey_needed: 0 };

interface VaultRow { version: number; r2_key: string; sha256: string; size: number; recipients: string; sealed_by: string; created_at: string }
const latestComplete = (env: Env) => env.DB.prepare(
  'SELECT version, sha256, size, created_at, sealed_by FROM sync_vault WHERE complete = 1 ORDER BY version DESC LIMIT 1',
).first<Omit<VaultRow, 'r2_key' | 'recipients'>>();

const approvedRecipients = async (env: Env) => (await env.DB.prepare(
  "SELECT id AS device_id, age_recipient FROM sync_devices WHERE status = 'approved' ORDER BY created_at, id",
).all<{ device_id: string; age_recipient: string }>()).results;

export async function syncStateFor(env: Env, device: DeviceRow, ip: string) {
  const state = await syncState(env);
  const approved = device.status === 'approved';
  await audit(env, { device_id: device.id, action: 'state', ip });
  return {
    device: { id: device.id, status: device.status },
    latest: (await latestComplete(env)) ?? null,
    recipients: approved ? await approvedRecipients(env) : [],
    recovery_recipient: approved ? state.recovery_recipient : null,
    rekey_needed: state.rekey_needed === 1,
  };
}

export async function openVault(env: Env, device: DeviceRow, version: number, ip: string): Promise<Response> {
  const row = await env.DB.prepare('SELECT * FROM sync_vault WHERE version = ? AND complete = 1').bind(version).first<VaultRow>();
  const object = row ? await env.FILES.get(row.r2_key) : null;
  await audit(env, { device_id: device.id, action: object ? 'fetch' : 'fetch_missing', version, ip });
  if (!row || !object) throw new AppError(404, 'NOT_FOUND', 'Không có phiên bản này (có thể đã bị dọn, hub giữ 10 bản mới nhất).');
  return new Response(object.body, {
    headers: {
      'content-type': 'application/octet-stream', 'cache-control': 'no-store',
      'x-sha256': row.sha256, 'x-version': String(row.version), 'content-length': String(row.size),
    },
  });
}

/** The ids a seal must name: every approved device, plus `recovery` once a recovery recipient is set. */
async function expectedRecipients(env: Env): Promise<string[]> {
  const ids = (await approvedRecipients(env)).map((r) => r.device_id);
  if ((await syncState(env)).recovery_recipient) ids.push('recovery');
  return ids.sort();
}

/**
 * Seals a new version on top of `base`. The row for base+1 is claimed first (its primary key is the lock), the bytes
 * stream to R2 with the client's sha256 checked by R2, then the row is marked complete and old versions are pruned.
 */
export async function sealVault(
  env: Env, device: DeviceRow, input: { base: string | undefined; sha256: string | undefined; recipients: string | undefined; length: number; body: ReadableStream | null },
  ip: string,
): Promise<{ version: number }> {
  const base = Number(input.base);
  if (!Number.isInteger(base) || base < 0) throw invalid('Thiếu hoặc sai tham số base.');
  const sha = (input.sha256 ?? '').toLowerCase();
  if (!HEX64.test(sha)) throw invalid('Thiếu header X-Sha256 (sha256 hex của gói).');
  if (!input.body || !Number.isInteger(input.length) || input.length <= 0) throw new AppError(411, 'LENGTH_REQUIRED', 'Cần Content-Length.');
  if (input.length > MAX_VAULT_BYTES) {
    await audit(env, { device_id: device.id, action: 'seal_too_large', ip });
    throw new AppError(413, 'TOO_LARGE', 'Gói vượt quá 95 MB.');
  }
  const sent = (input.recipients ?? '').split(',').map((s) => s.trim()).filter(Boolean).sort();
  const expected = await expectedRecipients(env);
  if (sent.length !== expected.length || sent.some((id, i) => id !== expected[i])) {
    await audit(env, { device_id: device.id, action: 'seal_recipients_stale', ip });
    throw new AppError(409, 'RECIPIENTS_STALE', 'Danh sách người nhận đã đổi; tải trạng thái mới rồi niêm phong lại.', { expected: expected.join(',') });
  }

  const stuckBefore = new Date(Date.now() - STUCK_UPLOAD_MS).toISOString();
  await env.DB.prepare('DELETE FROM sync_vault WHERE complete = 0 AND created_at < ?').bind(stuckBefore).run();
  const version = base + 1;
  const claimed = await env.DB.prepare(
    `INSERT INTO sync_vault (version, r2_key, sha256, size, recipients, sealed_by, complete, created_at)
     SELECT ?, ?, ?, ?, ?, ?, 0, ? WHERE (SELECT COALESCE(MAX(version), 0) FROM sync_vault) = ?
     ON CONFLICT (version) DO NOTHING`,
  ).bind(version, vaultKey(version), sha, input.length, sent.join(','), device.id, nowIso(), base).run();
  if (claimed.meta.changes !== 1) {
    const latest = await latestComplete(env);
    await audit(env, { device_id: device.id, action: 'seal_stale', version: base, ip });
    throw new AppError(409, 'STALE_BASE', 'Đã có phiên bản mới hơn; tải về, gộp rồi gửi lại.', { latest: String(latest?.version ?? 0) });
  }
  try {
    await env.FILES.put(vaultKey(version), input.body, { sha256: sha, httpMetadata: { contentType: 'application/octet-stream' } });
  } catch (error) {
    await env.DB.prepare('DELETE FROM sync_vault WHERE version = ? AND complete = 0').bind(version).run();
    console.error(JSON.stringify({ event: 'sync_vault_put_failed', device: device.id, version, error: String(error) }));
    throw error;
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE sync_vault SET complete = 1 WHERE version = ?').bind(version),
    // Sealed for the current set: the re-key the last approve/revoke asked for is done.
    env.DB.prepare('UPDATE sync_state SET rekey_needed = 0 WHERE id = 1'),
  ]);
  await audit(env, { device_id: device.id, action: 'seal', version, ip });
  await pruneVault(env);
  return { version };
}

async function pruneVault(env: Env): Promise<void> {
  const old = (await env.DB.prepare(
    'SELECT version, r2_key FROM sync_vault WHERE complete = 1 ORDER BY version DESC LIMIT -1 OFFSET ?',
  ).bind(KEEP_VERSIONS).all<{ version: number; r2_key: string }>()).results;
  for (const row of old) {
    await env.FILES.delete(row.r2_key);
    await env.DB.prepare('DELETE FROM sync_vault WHERE version = ?').bind(row.version).run();
  }
}

/** The first approved device sets the recovery recipient; replacing it needs the owner to clear it first. */
export async function setRecovery(env: Env, device: DeviceRow, body: Record<string, unknown>, ip: string): Promise<{ recovery_recipient: string }> {
  const recipient = typeof body.age_recipient === 'string' ? body.age_recipient.trim() : '';
  if (!AGE_RECIPIENT.test(recipient)) throw invalid('Không phải age recipient X25519 (age1…).', { age_recipient: 'age1…' });
  const result = await env.DB.prepare(
    'UPDATE sync_state SET recovery_recipient = ?, rekey_needed = 1 WHERE id = 1 AND recovery_recipient IS NULL',
  ).bind(recipient).run();
  if (result.meta.changes !== 1) {
    await audit(env, { device_id: device.id, action: 'recovery_refused', ip });
    throw new AppError(409, 'RECOVERY_SET', 'Đã có khóa khôi phục. Chủ dự án phải xóa khóa cũ trước.');
  }
  await audit(env, { device_id: device.id, action: 'recovery_set', ip });
  return { recovery_recipient: recipient };
}

export const isDeviceId = (id: string): boolean => DEVICE_ID.test(id);
