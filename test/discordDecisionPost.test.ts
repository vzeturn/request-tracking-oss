import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { requestImacAccess } from '../src/services/imacAccess';
import { openDecisionOf } from '../src/services/decisions';
import { pingOwner, postDecisionCard } from '../src/discord/decisionPost';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const DISCORD = { DISCORD_BOT_TOKEN: 'bot', DISCORD_CHANNEL_ID: 'main', DISCORD_OWNER_CHANNEL_ID: 'hub', DISCORD_OWNER_IDS: '42' };

async function ownerAsk(priority: string) {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret' } as never);
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc cần quyền' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  await env.DB.prepare("UPDATE requests SET status = 'in_progress', priority = ? WHERE id = ?").bind(priority, made.id).run();
  await requestImacAccess(ctxOf(env, AGENT), made.id, { missing: ['quyền admin GitHub org'], why: 'cần nâng gói trả phí GitHub Team' });
  Object.assign(env, DISCORD);
  return { env, id: made.id, askId: (await openDecisionOf(env, made.id))!.id };
}

function captureDiscord() {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (String(url).startsWith('https://discord.com')) posts.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return Response.json({ id: 'm1' });
  });
  return posts;
}

describe('decision card on Discord: who gets called (RT-0864)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('mentions the owner at once for urgent work, on the hub channel', async () => {
    const { env, askId } = await ownerAsk('urgent');
    const posts = captureDiscord();
    await postDecisionCard(env, askId);
    const card = posts.find((post) => post.url.endsWith('/channels/hub/messages'));
    expect(card?.body).toMatchObject({ content: '<@42>', allowed_mentions: { users: ['42'] } });
    expect(card?.body.flags).toBeUndefined();
  });

  it('posts the card by default; DISCORD_DECISIONS=off silences it', async () => {
    const { env, askId } = await ownerAsk('urgent');
    const posts = captureDiscord();
    await postDecisionCard(env, askId);
    expect(posts.some((post) => post.url.endsWith('/channels/hub/messages'))).toBe(true);
    Object.assign(env, { DISCORD_DECISIONS: 'off' });
    posts.length = 0;
    await postDecisionCard(env, askId);
    expect(posts).toEqual([]);
  });

  it('posts a normal-priority card silently, with no mention', async () => {
    const { env, askId } = await ownerAsk('normal');
    const posts = captureDiscord();
    await postDecisionCard(env, askId);
    const card = posts.find((post) => post.url.endsWith('/channels/hub/messages'));
    expect(card?.body).toMatchObject({ content: '', allowed_mentions: { users: [] }, flags: 4096 });
  });

  it('re-pings as a reply under the card, mentioning the owner', async () => {
    const env = testEnv(DISCORD as never);
    const posts = captureDiscord();
    await pingOwner(env, { requestId: 7, title: 'Gỡ lỗi thanh toán', urgency: 'urgent', round: 2, of: 4, card: { channelId: 'hub', messageId: 'm9' } });
    const ping = posts.find((post) => post.url.endsWith('/channels/hub/messages'));
    expect(ping?.body).toMatchObject({
      content: '<@42> ⏰ Nhắc 2/4 · RT-0007 đang chờ anh quyết định: Gỡ lỗi thanh toán · https://rt.test/r/7',
      allowed_mentions: { users: ['42'] },
      message_reference: { message_id: 'm9', fail_if_not_exists: false },
    });
  });
});
