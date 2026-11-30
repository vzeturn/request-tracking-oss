import type { Env } from '../env';
import { PRIORITIES, requestCode, type Priority } from '../shared';
import { eventStmt, type Ctx } from './context';
import { notify } from './notify';
import { systemCtx } from './slipNotice';
import { markUnblocker } from './unblocker';

/**
 * Blocker lane (RT-0555, ADR 0079). A request that another one waits on (a permission grant, a missing tool, a capability:
 * `waiting_on = 'hub'` with `waiting_blocked_by`) used to queue by its own priority, so a "high" grant blocking an urgent
 * customer request sat behind fresh work and nobody was called. Every cron run (and right after a request parks on a
 * blocker) this sweep:
 *  1. raises each open blocker to the highest priority of what it blocks, transitively, and at least to `high`;
 *  2. calls the owner once per ALERT_EVERY_MS when a blocker waits on a person (needs_info, the owner, the partner) or
 *     has blocked work for longer than STALE_MS, with the chain it holds up;
 *  3. flags a re-block: a request a blocker's hand-over resumed that parks on the hub again within REBLOCK_MS means the
 *     first fix did not hold, so the new blocker goes urgent and the old one gets a "tái chặn" event to fix at the root.
 * Every open blocker is also marked "Gỡ chặn" (RT-0561, src/services/unblocker.ts), which the cloud dispatcher and the
 * watcher take before all other work whatever the priority; the watcher also
 * ranks every blocker as an emergency so the capacity gate never defers it (agent/capacity.py).
 */

export const STALE_MS = 2 * 3_600_000;
export const ALERT_EVERY_MS = 6 * 3_600_000;
export const REBLOCK_MS = 24 * 3_600_000;
const FLOOR: Priority = 'high';
const CLOSED = ['delivered', 'accepted', 'rejected', 'cancelled'];
const MAX_DEPTH = 5;

const rankOf = (priority: string): number => {
  const at = (PRIORITIES as readonly string[]).indexOf(priority);
  return at < 0 ? 1 : at;
};

interface Edge { blocked: number; blocker: number; blocked_priority: string; since: string }
interface Node { id: number; priority: string; status: string; waiting_on: string; title: string; claimed_by?: string; claim_until?: string }

export interface BlockerPlan { id: number; from: Priority; to: Priority; blocks: number[] }

/**
 * The priority each blocker should have: the highest of everything it holds up, directly or through other blockers, never
 * below FLOOR. Pure, so it is tested without a database.
 */
export function planRaises(nodes: Map<number, Node>, edges: Edge[]): BlockerPlan[] {
  const blockedBy = new Map<number, Edge[]>();
  for (const edge of edges) blockedBy.set(edge.blocker, [...(blockedBy.get(edge.blocker) ?? []), edge]);
  const memo = new Map<number, number>();
  const effective = (id: number, own: string, depth: number, seen: Set<number>): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let top = rankOf(own);
    if (depth < MAX_DEPTH) {
      for (const edge of blockedBy.get(id) ?? []) {
        if (seen.has(edge.blocked)) continue; // a cycle never raises itself
        const next = new Set(seen).add(edge.blocked);
        top = Math.max(top, effective(edge.blocked, nodes.get(edge.blocked)?.priority ?? edge.blocked_priority, depth + 1, next));
      }
    }
    memo.set(id, top);
    return top;
  };
  const plans: BlockerPlan[] = [];
  for (const [id, list] of blockedBy) {
    const node = nodes.get(id);
    if (!node || CLOSED.includes(node.status)) continue;
    const target = Math.max(effective(id, node.priority, 0, new Set([id])), rankOf(FLOOR));
    if (target > rankOf(node.priority)) {
      plans.push({ id, from: node.priority as Priority, to: PRIORITIES[target] ?? FLOOR, blocks: list.map((e) => e.blocked) });
    }
  }
  return plans.sort((a, b) => a.id - b.id);
}

/** Why a blocker needs a person now, or '' when it is moving on its own. */
export function alertReason(node: Node, oldestSince: string, now: number): string {
  if (node.status === 'needs_info') return 'đang chờ bổ sung thông tin';
  if (node.status === 'submitted') return 'chưa được duyệt';
  if (node.waiting_on === 'owner') return 'đang chờ chủ dự án trả lời';
  if (node.waiting_on === 'partner') return 'đang chờ đối tác';
  // A session holding the blocker right now is working it (a file-scope sibling, a grant being done): no call.
  if (node.claimed_by && Date.parse(node.claim_until ?? '') > now) return '';
  const since = Date.parse(oldestSince);
  if (Number.isFinite(since) && now - since > STALE_MS) return `đã chặn việc khác hơn ${Math.floor((now - since) / 3_600_000)} giờ`;
  return '';
}

/** Right after a request parks on `blockerId`: raise that blocker now instead of waiting for the next cron run. */
export function raiseBlockerSoon(ctx: Ctx, blockerId: number): void {
  ctx.defer(runBlockerLane(ctx.env, Date.now(), blockerId).catch((error: unknown) => {
    console.error(JSON.stringify({ event: 'blocker_lane_failed', blocker: blockerId, error: String(error) }));
  }));
}

export interface LaneResult { raised: number; alerted: number; reblocked: number; marked: number }

/** One sweep of the blocker lane; `only` limits the raise to one blocker (called right after a request parks on it). */
export async function runBlockerLane(env: Env, now: number, only?: number): Promise<LaneResult> {
  const db = env.DB;
  const { results: edges } = await db.prepare(
    `SELECT w.id AS blocked, w.waiting_blocked_by AS blocker, w.priority AS blocked_priority, w.updated_at AS since
       FROM requests w WHERE w.status = 'in_progress' AND w.waiting_on = 'hub' AND w.waiting_blocked_by IS NOT NULL`,
  ).all<Edge>();
  if (edges.length === 0) return { raised: 0, alerted: 0, reblocked: 0, marked: 0 };
  const ids = [...new Set(edges.flatMap((e) => [e.blocked, e.blocker]))];
  const { results: rows } = await db.prepare(
    `SELECT id, priority, status, waiting_on, title, claimed_by, claim_until FROM requests WHERE id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(ids)).all<Node>();
  const nodes = new Map(rows.map((row) => [row.id, row]));
  const pending: Promise<unknown>[] = [];
  const ctx = systemCtx(env, pending);
  const at = new Date(now).toISOString();
  const codes = (list: number[]): string => list.map(requestCode).join(', ');

  const reblocked = only === undefined ? await flagReblocks(env, edges, nodes, now) : 0;
  // A re-block made the new blocker urgent in the table; read it again so the raise below starts from there.
  for (const id of reblocked > 0 ? [...nodes.keys()] : []) {
    const fresh = await db.prepare('SELECT priority FROM requests WHERE id = ?').bind(id).first<{ priority: string }>();
    if (fresh) nodes.set(id, { ...nodes.get(id)!, priority: fresh.priority });
  }

  // Every open blocker carries "Gỡ chặn" (RT-0561): taken before all other work, whatever its priority.
  let marked = 0;
  for (const [id, list] of groupByBlocker(edges)) {
    if (only !== undefined && id !== only) continue;
    const node = nodes.get(id);
    if (!node || CLOSED.includes(node.status)) continue;
    if (await markUnblocker(ctx, id, `Tự đánh dấu Gỡ chặn: đang chặn ${codes(list.map((e) => e.blocked))} (RT-0561)`)) marked += 1;
  }

  let raised = 0;
  for (const plan of planRaises(nodes, edges)) {
    if (only !== undefined && plan.id !== only) continue;
    const detail = `Tự nâng ưu tiên ${plan.from} → ${plan.to}: đang chặn ${codes(plan.blocks)} (làn gỡ chặn, RT-0555)`;
    const done = await db.batch([
      db.prepare('UPDATE requests SET priority = ?, updated_at = ? WHERE id = ? AND priority = ?').bind(plan.to, at, plan.id, plan.from),
      eventStmt(ctx, plan.id, 'priority_raised', detail, at),
    ]);
    if ((done[0]?.meta.changes ?? 0) === 0) continue;
    nodes.set(plan.id, { ...nodes.get(plan.id)!, priority: plan.to });
    raised += 1;
    notify(ctx, plan.id, 'Làn gỡ chặn: tự nâng ưu tiên', detail, { level: 'routine' });
  }

  let alerted = 0;
  if (only === undefined) {
    for (const [id, list] of groupByBlocker(edges)) {
      const node = nodes.get(id);
      if (!node || CLOSED.includes(node.status)) continue;
      const oldest = list.map((e) => e.since).sort()[0] ?? at;
      const reason = alertReason(node, oldest, now);
      if (!reason) continue;
      const last = await db.prepare(
        "SELECT created_at FROM events WHERE request_id = ? AND kind = 'blocker_alert' ORDER BY id DESC LIMIT 1",
      ).bind(id).first<{ created_at: string }>();
      if (last && now - Date.parse(last.created_at) < ALERT_EVERY_MS) continue;
      const blocked = list.map((e) => e.blocked);
      const headline = `Đang chặn ${blocked.length} yêu cầu: ${reason}`;
      const body = [
        `${requestCode(id)} (${node.title}) ${reason} và đang chặn ${codes(blocked)}.`,
        node.status === 'needs_info' || node.waiting_on === 'owner'
          ? 'Cần bạn: trả lời trên yêu cầu này để cả chuỗi chạy lại.'
          : 'Cần bạn: xem vì sao chưa phiên nào xử lý (máy/phiên cloud, quyền, khoá) hoặc cho phép bỏ qua.',
      ].join('\n');
      await eventStmt(ctx, id, 'blocker_alert', headline, at).run();
      notify(ctx, id, headline, body, { level: 'action', callOwner: true });
      alerted += 1;
    }
  }
  await Promise.allSettled(pending);
  if (raised || alerted || reblocked || marked) console.info(JSON.stringify({ event: 'blocker_lane', raised, alerted, reblocked, marked }));
  return { raised, alerted, reblocked, marked };
}

function groupByBlocker(edges: Edge[]): Map<number, Edge[]> {
  const byBlocker = new Map<number, Edge[]>();
  for (const edge of edges) byBlocker.set(edge.blocker, [...(byBlocker.get(edge.blocker) ?? []), edge]);
  return byBlocker;
}

/**
 * A request resumed by a blocker's hand-over (its 'answered' event names that blocker) that now waits on a different
 * blocker within REBLOCK_MS: the first fix did not hold. The new blocker goes urgent; the old one is marked once.
 */
async function flagReblocks(env: Env, edges: Edge[], nodes: Map<number, Node>, now: number): Promise<number> {
  const db = env.DB;
  const pending: Promise<unknown>[] = [];
  const ctx = systemCtx(env, pending);
  const at = new Date(now).toISOString();
  const after = new Date(now - REBLOCK_MS).toISOString();
  let flagged = 0;
  for (const edge of edges) {
    const answered = await db.prepare(
      "SELECT detail FROM events WHERE request_id = ? AND kind = 'answered' AND created_at >= ? ORDER BY id DESC LIMIT 1",
    ).bind(edge.blocked, after).first<{ detail: string }>();
    const old = /^RT-(\d+)/.exec(answered?.detail ?? '');
    if (!old || Number(old[1]) === edge.blocker) continue;
    const oldId = Number(old[1]);
    const mark = `${requestCode(edge.blocked)} lại bị chặn bởi ${requestCode(edge.blocker)}`;
    const seen = await db.prepare("SELECT 1 FROM events WHERE request_id = ? AND kind = 'reblocked' AND detail LIKE ?")
      .bind(oldId, `${mark}%`).first();
    if (seen) continue;
    const detail = `${mark} trong 24 giờ sau khi ${requestCode(oldId)} bàn giao: cách gỡ trước chưa triệt để, cần sửa tận gốc.`;
    await db.batch([
      eventStmt(ctx, oldId, 'reblocked', detail, at),
      eventStmt(ctx, edge.blocker, 'reblocked', detail, at),
      db.prepare("UPDATE requests SET priority = 'urgent', updated_at = ? WHERE id = ? AND priority <> 'urgent'").bind(at, edge.blocker),
    ]);
    const node = nodes.get(edge.blocker);
    if (node) nodes.set(edge.blocker, { ...node, priority: 'urgent' });
    notify(ctx, edge.blocker, 'Tái chặn: cách gỡ trước chưa triệt để', detail, { level: 'milestone' });
    flagged += 1;
  }
  await Promise.allSettled(pending);
  return flagged;
}
