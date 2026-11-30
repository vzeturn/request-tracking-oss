import type { Env } from '../env';
import { requestCode } from '../shared';
import { accountName, accountIdOf, limitHold, readings, stopPctsOf, type AccountId } from './accountLanes';

/**
 * Limit handover (owner 2026-11-23). A cloud session whose account reaches its usage gate often cannot call the hub any
 * more, and its request would sit under the claim for the whole stall window (30 minutes) before another account may
 * take it. When a reading puts an account over its gate, the hub hands that account's in-flight cloud requests back at
 * once: the claim and the pass are released and the request is due now, so the next ask of any account with quota left
 * takes it (the brief tells it to read handoff_note and the cloud/<code> branch and continue). Nothing is lost: the
 * request keeps its status, tasks, comments and branch.
 */
export async function handOverLimited(env: Env, account: AccountId, now: number): Promise<string[]> {
  const name = accountName(account);
  const reading = (await readings(env)).get(name) ?? null;
  const hold = limitHold(reading, now, await stopPctsOf(env));
  if (!hold) return [];
  const at = new Date(now).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT id FROM requests WHERE claimed_by = 'cloud' AND claim_account = ? AND status = 'in_progress' AND requires_imac = 0`,
  ).bind(name).all<{ id: number }>();
  const detail = `Account ${accountIdOf(name)} chạm ngưỡng ${hold.reason === 'weekly' ? 'tuần' : '5 giờ'} (${hold.pct}%): hub trả yêu cầu về hàng chờ ngay `
    + 'để account còn hạn mức làm tiếp từ handoff_note và nhánh cloud/<mã>, không chờ phiên cũ im lặng.';
  const codes: string[] = [];
  for (const { id } of results) {
    const released = await env.DB.prepare(
      `UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '', waiting_on = 'scheduled', waiting_until = ?2
         WHERE id = ?1 AND claimed_by = 'cloud' AND claim_account = ?3 AND status = 'in_progress'`,
    ).bind(id, at, name).run();
    if ((released.meta.changes ?? 0) === 0) continue;
    await env.DB.batch([
      env.DB.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(id),
      env.DB.prepare('UPDATE batch_items SET active = 0, released_at = ? WHERE request_id = ? AND active = 1').bind(at, id),
      env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub (điều phối)', 'agent', 'limit_handover', ?, ?)")
        .bind(id, detail, at),
    ]);
    codes.push(requestCode(id));
  }
  if (codes.length > 0) console.warn(JSON.stringify({ event: 'limit_handover', account: name, reason: hold.reason, pct: hold.pct, requests: codes }));
  return codes;
}
