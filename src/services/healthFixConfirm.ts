import type { Env } from '../env';
import { requestCode } from '../shared';
import { getSetting, setSetting } from './settings';

/**
 * RT-1154: a fix the self-check applied is only "đã tự sửa" once a later round sees the request taken again (a new
 * cloud pass, a write on it, or it left the work queue). Until then the finding is "đang xử lý"; a fix still
 * unconfirmed after PENDING_EXPIRES_MS comes back as an open finding instead of a claimed success.
 */
const PENDING_KEY = 'health_fix_pending';
export const PENDING_EXPIRES_MS = 90 * 60_000;

export interface PendingFix { key: string; title: string; ids: number[]; at: string }

export interface ConfirmedFinding { key: string; severity: 'high' | 'medium' | 'low'; title: string; detail: string; fixed: boolean }

const toMs = (value: string | null): number => {
  if (!value) return 0;
  const ms = Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(ms) ? 0 : ms;
};

export async function loadPending(env: Env): Promise<PendingFix[]> {
  const raw = await getSetting(env, PENDING_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('not a list');
    return (parsed as PendingFix[]).filter((fix) => Array.isArray(fix?.ids) && typeof fix.key === 'string' && typeof fix.at === 'string');
  } catch (error) {
    console.warn(JSON.stringify({ event: 'health_fix_pending_unreadable', error: String(error) }));
    return [];
  }
}

export async function savePending(env: Env, pending: PendingFix[], now: number): Promise<void> {
  await setSetting(env, PENDING_KEY, JSON.stringify(pending), new Date(now).toISOString());
}

/** True when something happened to the request after the fix: a new session, a write, or it is no longer to be worked. */
async function taken(env: Env, id: number, since: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT r.status, r.updated_at, (SELECT MAX(COALESCE(p.last_seen_at, p.created_at)) FROM cloud_passes p WHERE p.request_id = r.id) AS pass_seen,
       (SELECT MAX(p.created_at) FROM cloud_passes p WHERE p.request_id = r.id) AS pass_new FROM requests r WHERE r.id = ?`,
  ).bind(id).first<{ status: string; updated_at: string; pass_seen: string | null; pass_new: string | null }>();
  if (!row) return true;
  if (row.status !== 'in_progress' && row.status !== 'approved') return true;
  return toMs(row.updated_at) > since || toMs(row.pass_new) > since || toMs(row.pass_seen) > since;
}

export interface Confirmation { confirmed: ConfirmedFinding[]; expired: ConfirmedFinding[]; waiting: PendingFix[] }

/** Settles every pending fix against the current data: confirmed, expired without proof, or still waiting. */
export async function confirmPending(env: Env, pending: PendingFix[], now: number): Promise<Confirmation> {
  const out: Confirmation = { confirmed: [], expired: [], waiting: [] };
  for (const fix of pending) {
    const since = toMs(fix.at);
    let proof = 0;
    for (const id of fix.ids) if (await taken(env, id, since)) proof = id;
    const codes = fix.ids.map(requestCode).join(', ');
    if (proof > 0) {
      out.confirmed.push({ key: `fix_confirmed:${fix.key}`, severity: 'low', title: `${fix.title} (đã xác nhận)`, fixed: true,
        detail: `Lượt sau thấy ${requestCode(proof)} đã có người nhận hoặc có ghi mới sau lần sửa lúc ${fix.at}.` });
      console.warn(JSON.stringify({ event: 'health_fix_confirmed', key: fix.key, requests: codes }));
    } else if (now - since > PENDING_EXPIRES_MS) {
      out.expired.push({ key: `fix_unconfirmed:${fix.key}`, severity: 'medium', title: `${fix.title} (sửa lúc ${fix.at} chưa xác nhận được)`, fixed: false,
        detail: `Sau ${Math.round(PENDING_EXPIRES_MS / 60_000)} phút ${codes} vẫn chưa có người nhận mới hay ghi mới; không gắn "đã tự sửa".` });
      console.warn(JSON.stringify({ event: 'health_fix_unconfirmed', key: fix.key, requests: codes }));
    } else {
      out.waiting.push(fix);
    }
  }
  return out;
}
