import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { ACCOUNT_COOLDOWN_MS } from '../src/services/accountLanes';
import { fireStandby, liveSessions } from '../src/services/cloudDispatch';
import { blockingConstraint, summarize, summaryText, type AccountSeen, type RoundView } from '../src/services/dispatchBlock';
import { loadSkips, skipDetail, WAITING_CODE } from '../src/services/dispatchSkips';
import { snapshotText } from '../src/services/healthCheck';
import { holdersText, loadHolders } from '../src/services/sessionHolders';
import { createRequest } from '../src/services/requests';
import { FEATURE, OWNER, approveIfPending, ctxOf, testEnv } from './d1';

// RT-1648: no_free_session is left only when every eligible seat is taken; any other skip names its exact constraint.
const seen = (over: Partial<AccountSeen> = {}): AccountSeen => ({
  account: 'account-3', sessions: 3, counted: 1, lane: new Set([1, 2]), slots: new Set([1, 2]), why: '', ...over,
});
const view = (over: Partial<RoundView> = {}): RoundView => ({ reason: '', wokenFor: new Set(), seen: [seen()], queued: new Set([1, 2, 3]), ...over });

describe('blockingConstraint', () => {
  it('names the request the round woke a session for', () => {
    expect(blockingConstraint(1, view({ wokenFor: new Set([1]) }))).toBe('woken');
  });
  it("uses the round's own reason when no account was looked at", () => {
    expect(blockingConstraint(1, view({ seen: [], reason: 'all_accounts_cooling' }))).toBe('all_accounts_cooling');
    expect(blockingConstraint(1, view({ seen: [], reason: '' }))).toBe('no_ready_account');
  });
  it('says the request is not in the wake queue', () => {
    expect(blockingConstraint(9, view())).toBe('not_in_queue');
  });
  it('says no ready account takes its project (the incident: one dedicated account ready, the others paused)', () => {
    expect(blockingConstraint(3, view())).toBe('no_lane_account');
  });
  it('says its project has no free slot, or the gate stayed closed', () => {
    expect(blockingConstraint(2, view({ seen: [seen({ slots: new Set([1]) })] }))).toBe('no_slots');
    expect(blockingConstraint(2, view({ seen: [seen({ slots: new Set(), why: 'below_threshold' })] }))).toBe('below_threshold');
  });
  it('keeps no_free_session only when every eligible account with a slot for it is at its cap', () => {
    expect(blockingConstraint(2, view({ seen: [seen({ counted: 3, why: 'cap_full' })] }))).toBe(WAITING_CODE);
    expect(blockingConstraint(2, view({ seen: [seen({ counted: 3, why: 'cap_full' }), seen({ account: 'account-1', counted: 0, why: 'fires_spent' })] })))
      .toBe('fires_spent');
  });
  it('says the round woke sessions for work queued before it', () => {
    expect(blockingConstraint(2, view())).toBe('queued_behind');
  });
});

describe('round summary', () => {
  it('counts only the eligible caps and lists who was left out', () => {
    const summary = summarize(view(), '2026-11-29T17:55:33.409Z', { max: 12, live: 2 }, [
      { account: 'account-1', excluded: 'paused' }, { account: 'account-2', excluded: 'paused' }, { account: 'account-3' }, { account: 'account-4', excluded: 'paused' },
    ], [2, 3]);
    expect(summary).toMatchObject({ max: 12, eligible: 3, live: 2, excluded: { paused: ['account-1', 'account-2', 'account-4'] } });
    expect(summary.requests).toEqual([{ id: 2, reason: 'queued_behind' }, { id: 3, reason: 'no_lane_account' }]);
    expect(summaryText(summary)).toContain('phiên tối đa 12, đủ điều kiện 3, đang chạy 2');
    expect(summaryText(summary)).toContain('bị loại: paused: account-1, account-2, account-4');
  });
});

describe('standby round with one dedicated account ready (RT-1648)', () => {
  const NOW = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  afterEach(() => vi.restoreAllMocks());

  async function setup(): Promise<Env> {
    const env = testEnv({
      FILE_LINK_SECRET: 'test-secret', ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one', CLOUD_DISPATCH_TOKEN: 'dispatch-1',
      ROUTINE_FIRE_URL_3: 'https://api.test/fire-3', ROUTINE_FIRE_TOKEN_3: 'three', CLOUD_DISPATCH_TOKEN_3: 'dispatch-3', ROUTINE_PROJECTS_3: 'site-backup',
    } as never);
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":1}', '2026-01-01T00:00:00Z')").run();
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    await env.DB.prepare("UPDATE projects SET github = 'example-org/site-backup' WHERE id = 'site-backup'").run();
    await env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').bind('standby_cooldown_account-1', iso(NOW + ACCOUNT_COOLDOWN_MS), iso(NOW)).run();
    return env;
  }
  const make = async (env: Env, project: string): Promise<number> => {
    const made = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: project, title: `Việc ${project} chờ phiên` });
    await approveIfPending(ctxOf(env, OWNER), made.id);
    return made.id;
  };

  it('records no_lane_account, not no_free_session, for due work no ready account takes, with the eligible seats', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const env = await setup();
    const due = await make(env, 'pad-order');
    await env.DB.prepare(
      "UPDATE requests SET status = 'in_progress', waiting_on = 'scheduled', waiting_until = ?, waiting_note = 'Chờ build', claimed_by = '' WHERE id = ?",
    ).bind(iso(NOW - 30 * 60_000), due).run();
    await make(env, 'site-backup');
    const fetcher = (async () => new Response('{}')) as unknown as typeof fetch;
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    const skip = (await loadSkips(env, NOW)).skips.get(due);
    expect(skip?.reason).toBe('no_lane_account');
    expect(skipDetail(skip, iso(NOW))).toContain('không tài khoản sẵn sàng nào nhận dự án này');
    const blocked = info.mock.calls.map((c) => String(c[0])).find((line) => line.includes('"dispatch_blocked"'));
    expect(blocked).toBeDefined();
    const parsed = JSON.parse(blocked ?? '{}') as { eligible: number; max: number; excluded: Record<string, string[]>; requests: unknown[] };
    expect(parsed.eligible).toBeLessThan(parsed.max);
    expect(parsed.excluded.cooldown).toEqual(['account-1']);
    expect(parsed.requests).toEqual([{ id: due, reason: 'no_lane_account' }]);
    const holders = await loadHolders(env);
    expect(holdersText(holders)).toContain(`đủ điều kiện ${parsed.eligible}; bị loại: cooldown: account-1`);
  });

  it('shows the hub overview the same live session count the dispatcher uses', async () => {
    const env = await setup();
    const live = await liveSessions(env, NOW);
    expect(live).toBe(0);
    // A request still marked as held by the cloud with no live pass is no session: the overview used to count it (3 vs 2).
    const held = { id: 1, project_id: 'pad-order', status: 'in_progress', claimed_by: 'cloud', claim_until: iso(NOW + 3_600_000), waiting_on: '' } as never;
    const text = snapshotText([held], [], NOW, live);
    expect(text).toContain('phiên cloud giữ 0)');
  });
});
