import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportOverdue } from '../src/services/cloudDispatch';
import { loadSkips, recordSkips, refineSkips, skipDetail, WAITING_CODE } from '../src/services/dispatchSkips';
import { probe, type HealthRow } from '../src/services/healthCheck';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const min = (n: number) => n * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** An approved request parked as scheduled and due `dueAgo` minutes ago, held by nobody. */
async function overdue(env: ReturnType<typeof testEnv>, now: number, extra = ''): Promise<number> {
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), created.id, 'approve');
  await env.DB.prepare(
    `UPDATE requests SET status = 'in_progress', waiting_on = 'scheduled', waiting_until = ?, waiting_note = 'Chờ build', claimed_by = '' ${extra} WHERE id = ?`,
  ).bind(iso(now - min(30)), created.id).run();
  return created.id;
}

afterEach(() => vi.restoreAllMocks());

describe('dispatch skip reasons (RT-1122)', () => {
  it('records a different reason code per overdue request, with the round time, and counts rounds in a row', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = testEnv();
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const now = Date.now();
    const waiting = await overdue(env, now);
    const imac = await overdue(env, now, ', requires_imac = 1');
    await reportOverdue(env, now);
    let loaded = await loadSkips(env);
    expect(loaded.lastRound).toBe(iso(now));
    expect(loaded.skips.get(waiting)).toMatchObject({ reason: WAITING_CODE, streak: 1, last_at: iso(now) });
    expect(loaded.skips.get(imac)).toMatchObject({ reason: 'requires_imac', streak: 1 });
    await reportOverdue(env, now + min(5));
    loaded = await loadSkips(env);
    expect(loaded.skips.get(waiting)).toMatchObject({ streak: 2, last_at: iso(now + min(5)) });
    expect(loaded.lastRound).toBe(iso(now + min(5)));
  });

  it('replaces the generic reason with the round reason, and drops the row once the request is taken', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = testEnv();
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const now = Date.now();
    const id = await overdue(env, now);
    await reportOverdue(env, now);
    await refineSkips(env, now, 'no_room');
    expect((await loadSkips(env)).skips.get(id)?.reason).toBe('no_room');
    await env.DB.prepare("UPDATE requests SET waiting_until = ? WHERE id = ?").bind(iso(now + min(60)), id).run();
    await reportOverdue(env, now + min(5));
    expect((await loadSkips(env)).skips.has(id)).toBe(false);
  });

  it('labels cap_full as a skip reason (RT-1250)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = testEnv();
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const now = Date.now();
    const id = await overdue(env, now);
    await reportOverdue(env, now);
    await refineSkips(env, now, 'cap_full');
    expect((await loadSkips(env)).skips.get(id)?.reason).toBe('cap_full');
  });

  it('records nothing for a request when no round saw it', async () => {
    const env = testEnv();
    await recordSkips(env, [], Date.now());
    const loaded = await loadSkips(env);
    expect(loaded.skips.size).toBe(0);
    expect(skipDetail(undefined, '')).toBe('Dispatcher chưa xét yêu cầu này (lượt dispatcher chạy cuối: chưa có lượt nào).');
  });
});

describe('due and untaken finding (RT-1122)', () => {
  const now = Date.parse('2026-11-25T02:30:33Z');
  const row = (): HealthRow => ({
    id: 1101, project_id: 'dev-library', status: 'in_progress', title: 't', waiting_on: 'scheduled', waiting_note: 'Chờ', waiting_until: iso(now - min(30)),
    waiting_blocked_by: null, claimed_by: '', claim_until: '', updated_at: iso(now - min(30)), claimed_at: '', claim_renewed_at: '', holder_seen_at: null,
    blocker_status: null, blocker_claimed_by: null, blocker_claim_until: null, blocker_updated_at: null, pass_seen: iso(now - min(60)), open_needs: 0,
    batch_id: null, batch_seen: null, batch_at: null,
  });

  it('names the latest reason, the rounds in a row and the last dispatcher round', () => {
    const skips = new Map([[1101, { reason: 'no_room', streak: 6, last_at: iso(now - min(5)) }]]);
    const [finding] = probe([row()], [], now, undefined, undefined, skips, iso(now - min(5)));
    expect(finding?.key).toBe('answer_not_taken:1101');
    expect(finding?.detail).toContain('no_room (hết chỗ cho phiên cloud), 6 lượt liên tiếp');
    expect(finding?.detail).toContain(`lượt dispatcher chạy cuối: ${iso(now - min(5))}`);
  });

  it('says the dispatcher has not looked at it when no round recorded the request', () => {
    const [finding] = probe([row()], [], now, undefined, undefined, new Map(), iso(now - min(5)));
    expect(finding?.detail).toContain('Dispatcher chưa xét yêu cầu này');
    expect(finding?.detail).toContain(iso(now - min(5)));
  });
});
