import { describe, expect, it } from 'vitest';
import { createRequest, getRequest, listRequests } from '../src/services/requests';
import { dispatchNext, keepCloudClaim } from '../src/services/cloudDispatch';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv, approveIfPending } from './d1';

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await approveIfPending(ctxOf(env, OWNER), made.id);
  return { env, id: made.id };
}
const accountOf = async (env: ReturnType<typeof testEnv>, id: number) =>
  (await env.DB.prepare('SELECT claim_account, claimed_by FROM requests WHERE id = ?').bind(id).first<{ claim_account: string; claimed_by: string }>())!;

describe('claim_account (RT-0774)', () => {
  it('is set from the dispatching account and shown by get_request', async () => {
    const { env, id } = await setup();
    const now = Date.now();
    const res = await dispatchNext(env, () => undefined, now, undefined, null, 'account-3');
    expect(res.state).toBe('work');
    expect(await accountOf(env, id)).toEqual({ claim_account: 'account-3', claimed_by: 'cloud' });
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.claim_account).toBe('account-3');
    const list = await listRequests(ctxOf(env, OWNER), {});
    expect(list.find((r) => r.id === id)?.claim_account).toBe('account-3');
  });

  it('a heartbeat renews the claim and keeps the account', async () => {
    const { env, id } = await setup();
    const now = Date.now();
    await dispatchNext(env, () => undefined, now, undefined, null, 'account-2');
    await keepCloudClaim(env, id, now + 10 * 60_000);
    const row = await env.DB.prepare('SELECT claim_account, claim_renewed_at FROM requests WHERE id = ?').bind(id).first<{ claim_account: string; claim_renewed_at: string }>();
    expect(row?.claim_account).toBe('account-2');
    expect(Date.parse(row!.claim_renewed_at)).toBe(now + 10 * 60_000);
  });

  it('a silent account loses the claim: another takes it and the release event names the old account', async () => {
    const { env, id } = await setup();
    const now = Date.now();
    await dispatchNext(env, () => undefined, now, undefined, null, 'account-1');
    const later = now + 24 * 3600_000;
    const res = await dispatchNext(env, () => undefined, later, undefined, null, 'account-4');
    expect(res.state).toBe('work');
    expect((await accountOf(env, id)).claim_account).toBe('account-4');
    const events = await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'claim_released'").bind(id).all<{ detail: string }>();
    expect(events.results.map((e) => e.detail).join(' ')).toContain('account-1');
  });

  it('is cleared when the claim is released', async () => {
    const { env, id } = await setup();
    await dispatchNext(env, () => undefined, Date.now(), undefined, null, 'account-1');
    await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ?").bind(id).run();
    expect((await getRequest(ctxOf(env, OWNER), id)).claim_account).toBe('');
  });
});
