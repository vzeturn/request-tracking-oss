import type { Env } from '../env';

/**
 * Owner escalation (RT-0864 addendum, ADR 0115): urgent work that waits on the owner must not sit unseen. The urgency
 * of a request decides how its owner wait is pushed:
 * - urgent (priority urgent, or severity critical/blocker): the card mentions the owner at once, and the cron re-pings
 *   every 15 minutes until answered, at most 4 times;
 * - high (priority high): mention at once, one re-ping after 1 hour;
 * - normal: the card only, no mention and no re-ping (the web list shows it).
 * Re-pings run in the existing cron (no AI call), once per wait episode (`owner_pings`, keyed by the 'waiting' event that
 * started the wait), and stop as soon as the request no longer waits on the owner.
 */

export type Urgency = 'urgent' | 'high' | 'normal';

export interface EscalationPlan { mention: boolean; everyMs: number; maxRepings: number }

const MINUTE = 60_000;
export const ESCALATION: Record<Urgency, EscalationPlan> = {
  urgent: { mention: true, everyMs: 15 * MINUTE, maxRepings: 4 },
  high: { mention: true, everyMs: 60 * MINUTE, maxRepings: 1 },
  normal: { mention: false, everyMs: 0, maxRepings: 0 },
};

export function urgencyOf(priority: unknown, severity: unknown): Urgency {
  if (priority === 'urgent' || severity === 'critical' || severity === 'blocker') return 'urgent';
  return priority === 'high' ? 'high' : 'normal';
}

/**
 * Whether re-ping number `pings + 1` is due: the n-th re-ping falls at `since + n × every`, and two re-pings are never
 * closer than `every` (a cron that missed ticks catches up one re-ping per interval, not in a burst).
 */
export function repingDue(urgency: Urgency, sinceMs: number, pings: number, lastPingMs: number, now: number): boolean {
  const plan = ESCALATION[urgency];
  if (plan.maxRepings === 0 || pings >= plan.maxRepings) return false;
  if (now < sinceMs + (pings + 1) * plan.everyMs) return false;
  return lastPingMs === 0 || now - lastPingMs >= plan.everyMs;
}

/** One re-ping: which request, which round, and the decision card to answer on when there is one. */
export interface OwnerPing {
  requestId: number; title: string; urgency: Urgency; round: number; of: number;
  card: { channelId: string; messageId: string } | null;
}

/** Sends a re-ping (the Discord adapter, plugged in by the composition root). */
export type OwnerPinger = (env: Env, ping: OwnerPing) => Promise<void>;
let pinger: OwnerPinger | null = null;
export function useOwnerPinger(send: OwnerPinger | null): void { pinger = send; }

interface Waiting {
  id: number; title: string; priority: string; severity: string | null; episode: number | null; since: string | null;
  pings: number | null; last_ping_at: string | null; channel_id: string | null; message_id: string | null;
}

/**
 * Cron step: re-pings every owner wait that is due. A round is claimed before it is sent (pings = pings + 1 only while
 * it still holds the value read), so two overlapping cron runs never send the same round twice. A failed send is logged
 * and not retried: the next round comes on schedule. Returns the number of re-pings sent.
 */
export async function runOwnerRepings(env: Env, now: number): Promise<number> {
  if (!pinger) return 0;
  const rows = (await env.DB.prepare(
    `SELECT r.id, r.title, r.priority, r.severity, w.id AS episode, w.created_at AS since, p.pings, p.last_ping_at,
            d.discord_channel_id AS channel_id, d.discord_message_id AS message_id
       FROM requests r
       JOIN events w ON w.id = (SELECT MAX(e.id) FROM events e WHERE e.request_id = r.id AND e.kind = 'waiting')
       LEFT JOIN owner_pings p ON p.request_id = r.id AND p.episode = w.id
       LEFT JOIN decision_asks d ON d.id = (SELECT MAX(x.id) FROM decision_asks x WHERE x.request_id = r.id AND x.status = 'open' AND x.discord_message_id <> '')
      WHERE r.status = 'in_progress' AND r.waiting_on = 'owner' AND (r.priority IN ('urgent', 'high') OR r.severity IN ('critical', 'blocker'))`,
  ).all<Waiting>()).results;
  let sent = 0;
  for (const row of rows) {
    if (row.episode === null || !row.since) continue;
    const urgency = urgencyOf(row.priority, row.severity);
    const pings = Number(row.pings ?? 0);
    const last = row.last_ping_at ? Date.parse(row.last_ping_at) : 0;
    if (!repingDue(urgency, Date.parse(row.since), pings, Number.isNaN(last) ? 0 : last, now)) continue;
    await env.DB.prepare('INSERT OR IGNORE INTO owner_pings (request_id, episode, pings, last_ping_at) VALUES (?, ?, 0, \'\')')
      .bind(row.id, row.episode).run();
    const claimed = await env.DB.prepare('UPDATE owner_pings SET pings = pings + 1, last_ping_at = ? WHERE request_id = ? AND episode = ? AND pings = ?')
      .bind(new Date(now).toISOString(), row.id, row.episode, pings).run();
    if ((claimed.meta.changes ?? 0) === 0) continue;
    try {
      await pinger(env, {
        requestId: row.id, title: row.title, urgency, round: pings + 1, of: ESCALATION[urgency].maxRepings,
        card: row.message_id && row.channel_id ? { channelId: row.channel_id, messageId: row.message_id } : null,
      });
      sent += 1;
    } catch (error) {
      console.error(JSON.stringify({ event: 'owner_reping_failed', request_id: row.id, round: pings + 1, error: String(error) }));
    }
  }
  return sent;
}
