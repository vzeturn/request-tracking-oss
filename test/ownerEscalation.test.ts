import { afterEach, describe, expect, it } from 'vitest';
import { createRequest } from '../src/services/requests';
import { act, answerOption, setWaiting } from '../src/services/workflow';
import { ESCALATION, repingDue, runOwnerRepings, urgencyOf, useOwnerPinger, type OwnerPing } from '../src/services/ownerEscalation';
import type { Env } from '../src/env';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const MIN = 60_000;

describe('owner escalation schedule (RT-0864)', () => {
  it('reads urgency from priority and severity', () => {
    expect(urgencyOf('urgent', null)).toBe('urgent');
    expect(urgencyOf('normal', 'critical')).toBe('urgent');
    expect(urgencyOf('low', 'blocker')).toBe('urgent');
    expect(urgencyOf('high', 'minor')).toBe('high');
    expect(urgencyOf('normal', 'major')).toBe('normal');
    expect(ESCALATION.urgent.mention && ESCALATION.high.mention && !ESCALATION.normal.mention).toBe(true);
  });

  it('re-pings urgent work every 15 minutes, 4 times at most, never two within one interval', () => {
    expect(repingDue('urgent', 0, 0, 0, 14 * MIN)).toBe(false);
    expect(repingDue('urgent', 0, 0, 0, 15 * MIN)).toBe(true);
    expect(repingDue('urgent', 0, 1, 15 * MIN, 29 * MIN)).toBe(false);
    expect(repingDue('urgent', 0, 1, 15 * MIN, 30 * MIN)).toBe(true);
    expect(repingDue('urgent', 0, 3, 45 * MIN, 60 * MIN)).toBe(true);
    expect(repingDue('urgent', 0, 4, 60 * MIN, 600 * MIN)).toBe(false);
    // A cron that missed ticks catches up one round per interval, not in a burst.
    expect(repingDue('urgent', 0, 1, 50 * MIN, 55 * MIN)).toBe(false);
  });

  it('re-pings high work once after an hour and normal work never', () => {
    expect(repingDue('high', 0, 0, 0, 59 * MIN)).toBe(false);
    expect(repingDue('high', 0, 0, 0, 60 * MIN)).toBe(true);
    expect(repingDue('high', 0, 1, 60 * MIN, 600 * MIN)).toBe(false);
    expect(repingDue('normal', 0, 0, 0, 10_000 * MIN)).toBe(false);
  });
});

async function waitingOnOwner(priority: string, severity: string | null = null) {
  const env = testEnv();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc chờ chủ dự án' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  await env.DB.prepare("UPDATE requests SET status = 'in_progress', priority = ?, severity = ? WHERE id = ?").bind(priority, severity, made.id).run();
  await setWaiting(ctxOf(env, AGENT), made.id, { waiting_on: 'owner', note: 'Deploy bản này lên production bây giờ?', options: ['Deploy ngay', 'Để tối'] });
  return { env, id: made.id, since: await sinceOf(env, made.id) };
}

const sinceOf = async (env: Env, id: number) =>
  Date.parse((await env.DB.prepare("SELECT created_at FROM events WHERE request_id = ? AND kind = 'waiting' ORDER BY id DESC LIMIT 1").bind(id).first<{ created_at: string }>())!.created_at);

describe('owner re-pings in the cron (RT-0864)', () => {
  const sent: OwnerPing[] = [];
  afterEach(() => { useOwnerPinger(null); sent.length = 0; });
  const listen = () => useOwnerPinger(async (_, ping) => { sent.push(ping); });

  it('re-pings an urgent owner wait on schedule, once per round even when two crons overlap, and stops at 4', async () => {
    const { env, since } = await waitingOnOwner('urgent');
    listen();
    expect(await runOwnerRepings(env, since + 10 * MIN)).toBe(0);
    const [first, overlap] = await Promise.all([runOwnerRepings(env, since + 15 * MIN), runOwnerRepings(env, since + 15 * MIN)]);
    expect(first + overlap).toBe(1);
    for (const at of [30, 45, 60, 75, 90]) await runOwnerRepings(env, since + at * MIN);
    expect(sent.map((ping) => [ping.round, ping.of, ping.urgency])).toEqual([[1, 4, 'urgent'], [2, 4, 'urgent'], [3, 4, 'urgent'], [4, 4, 'urgent']]);
    expect(sent[0]?.card).toBeNull();
  });

  it('treats a critical bug as urgent, re-pings high work once after an hour, and leaves normal work to the digest', async () => {
    listen();
    const critical = await waitingOnOwner('normal', 'critical');
    expect(await runOwnerRepings(critical.env, critical.since + 15 * MIN)).toBe(1);

    const high = await waitingOnOwner('high');
    expect(await runOwnerRepings(high.env, high.since + 30 * MIN)).toBe(0);
    expect(await runOwnerRepings(high.env, high.since + 60 * MIN)).toBe(1);
    expect(await runOwnerRepings(high.env, high.since + 300 * MIN)).toBe(0);

    const normal = await waitingOnOwner('normal');
    expect(await runOwnerRepings(normal.env, normal.since + 1000 * MIN)).toBe(0);
  });

  it('stops as soon as the owner answers, and a new wait starts its own rounds', async () => {
    const { env, id, since } = await waitingOnOwner('urgent');
    listen();
    expect(await runOwnerRepings(env, since + 15 * MIN)).toBe(1);
    await answerOption(ctxOf(env, OWNER), id, 0);
    expect(await runOwnerRepings(env, since + 30 * MIN)).toBe(0);

    await env.DB.prepare("UPDATE requests SET status = 'in_progress', waiting_on = '' WHERE id = ?").bind(id).run();
    await setWaiting(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Câu hỏi mới cho chủ dự án?', options: ['Có', 'Không'] });
    const again = await sinceOf(env, id);
    expect(await runOwnerRepings(env, again + 15 * MIN)).toBe(1);
    expect(sent.map((ping) => ping.round)).toEqual([1, 1]);
  });

  it('sends nothing without a pinger (tests, scripts)', async () => {
    const { env, since } = await waitingOnOwner('urgent');
    expect(await runOwnerRepings(env, since + 15 * MIN)).toBe(0);
  });
});
