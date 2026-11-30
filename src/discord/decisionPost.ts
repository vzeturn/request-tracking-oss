import { csv, type Env } from '../env';
import { SUPPRESS_NOTIFICATIONS, discord, decisionCardsEnabled } from './api';
import { decisionMessage } from './decisionCard';
import { loadDecision, type DecisionCardPort, type DecisionRow } from '../services/decisions';
import { pushOwners } from '../services/webPush';
import { ESCALATION, urgencyOf, type OwnerPing } from '../services/ownerEscalation';
import { requestCode } from '../shared';

/**
 * The Discord side of decision asks (RT-0864, ADR 0115): posts a card on the owner's channel (DISCORD_OWNER_CHANNEL_ID,
 * else the main channel; never a partner's channel, since the analysis is internal) and redraws it. Plugged into the
 * services through the DecisionCardPort in the composition root (src/index.ts), so services never import Discord.
 */

const hubChannel = (env: Env): string => env.DISCORD_OWNER_CHANNEL_ID || env.DISCORD_CHANNEL_ID || '';

const messageOf = (env: Env, row: DecisionRow): Record<string, unknown> => decisionMessage({
  id: row.id, requestId: row.request_id, ask: row.ask, status: row.status, tier: row.tier, tierReason: row.tier_reason,
  answer: row.answer, answeredBy: row.answered_by, publicUrl: env.PUBLIC_URL,
});

/**
 * Posts the card. An owner ask on urgent or high work mentions the owners; a normal one and a card the
 * hub already answered are delivered silently (the web list shows open owner waits). Runs deferred like every Discord write: a Discord
 * outage never fails the session's call; it is logged.
 */
export async function postDecisionCard(env: Env, id: number): Promise<void> {
  if (!decisionCardsEnabled(env)) return;
  try {
    const row = await loadDecision(env, id);
    const channel = hubChannel(env);
    const request = await env.DB.prepare('SELECT priority, severity FROM requests WHERE id = ?').bind(row.request_id)
      .first<{ priority: string; severity: string | null }>();
    const loud = row.status === 'open' && row.tier === 'owner' && ESCALATION[urgencyOf(request?.priority, request?.severity)].mention;
    const called = loud ? csv(env.DISCORD_OWNER_IDS) : [];
    const posted = await discord<{ id: string }>(env, 'POST', `/channels/${channel}/messages`, {
      ...messageOf(env, row),
      content: called.map((user) => `<@${user}>`).join(' '),
      allowed_mentions: { users: called },
      ...(called.length > 0 ? {} : { flags: SUPPRESS_NOTIFICATIONS }),
    });
    // The phone push comes with the owner alert (ownerAlerts.ts, RT-0866), which does not depend on Discord.
    await env.DB.prepare('UPDATE decision_asks SET discord_channel_id = ?, discord_message_id = ? WHERE id = ?').bind(channel, posted.id, id).run();
  } catch (error) {
    console.error(JSON.stringify({ event: 'decision_card_post_failed', decision: id, error: String(error) }));
  }
}

/** Redraws a posted card in its current state (collapsed once answered or closed). */
export async function refreshDecisionCard(env: Env, row: DecisionRow): Promise<void> {
  if (!decisionCardsEnabled(env) || !row.discord_message_id) return;
  try {
    await discord(env, 'PATCH', `/channels/${row.discord_channel_id}/messages/${row.discord_message_id}`, messageOf(env, row));
  } catch (error) {
    console.error(JSON.stringify({ event: 'decision_card_refresh_failed', decision: row.id, error: String(error) }));
  }
}

/** A re-ping of an owner wait (ownerEscalation): a short line that mentions the owners, under the decision card when there is one. */
export async function pingOwner(env: Env, ping: OwnerPing): Promise<void> {
  const code = requestCode(ping.requestId);
  // The phone push is the call itself; Discord adds the mention where the card is.
  await pushOwners(env, ping.requestId, `Nhắc ${ping.round}/${ping.of}: ${code} đang chờ anh quyết định`);
  if (!decisionCardsEnabled(env)) return;
  const owners = csv(env.DISCORD_OWNER_IDS);
  const channel = ping.card?.channelId || hubChannel(env);
  await discord(env, 'POST', `/channels/${channel}/messages`, {
    content: `${owners.map((user) => `<@${user}>`).join(' ')} ⏰ Nhắc ${ping.round}/${ping.of} · ${code} đang chờ anh quyết định: ${ping.title.slice(0, 150)} · ${env.PUBLIC_URL}/r/${ping.requestId}`.trim(),
    allowed_mentions: { users: owners },
    ...(ping.card ? { message_reference: { message_id: ping.card.messageId, fail_if_not_exists: false } } : {}),
  });
}

export const discordDecisionCards: DecisionCardPort = { post: postDecisionCard, refresh: refreshDecisionCard };

/** The daily "AI decided for you" summary (RT-1048): one silent message on the owner's channel; a Discord error propagates so the cron does not mark the day sent. */
export async function postDecisionDigest(env: Env, text: string): Promise<void> {
  await discord(env, 'POST', `/channels/${hubChannel(env)}/messages`, { content: text.slice(0, 1900), flags: SUPPRESS_NOTIFICATIONS, allowed_mentions: { parse: [] } });
}
