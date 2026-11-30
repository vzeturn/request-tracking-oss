import type { Env } from '../env';

/** Owner 2026-11-27: work nobody is doing is queued, never left "in progress". */
export const IDLE_REQUEUE_MS = 90 * 60_000;

/**
 * Puts an in-progress request back to approved (shown as queued) when it waits on nobody, holds no live claim and has
 * had no update for IDLE_REQUEUE_MS, so the dispatcher or a watcher can pick it up again. Returns the count moved.
 */
export async function runRequeueIdle(env: Env, now: number): Promise<number> {
  const at = new Date(now).toISOString();
  const idle = new Date(now - IDLE_REQUEUE_MS).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT id FROM requests WHERE status = 'in_progress' AND COALESCE(waiting_on, '') = ''
       AND (COALESCE(claimed_by, '') = '' OR COALESCE(claim_until, '') <= ?) AND updated_at <= ? LIMIT 100`,
  ).bind(at, idle).all<{ id: number }>();
  let moved = 0;
  for (const { id } of results) {
    const [upd] = await env.DB.batch([
      env.DB.prepare("UPDATE requests SET status = 'approved', updated_at = ? WHERE id = ? AND status = 'in_progress' AND COALESCE(waiting_on, '') = '' AND updated_at <= ?").bind(at, id, idle),
    ]);
    if ((upd?.meta.changes ?? 0) === 0) continue;
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub', 'system', 'requeue_idle', 'Đang làm → Chờ làm: không ai xử lý hơn 90 phút', ?)").bind(id, at).run();
    moved += 1;
  }
  if (moved > 0) console.info(JSON.stringify({ event: 'requeue_idle', moved }));
  return moved;
}
