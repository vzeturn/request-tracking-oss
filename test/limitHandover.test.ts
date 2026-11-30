import { describe, expect, it } from 'vitest';
import { dispatchBatch } from '../src/services/batches';
import { ingestClaudeLimits } from '../src/services/claudeAccounts';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// Owner 2026-11-23: an account that reaches its usage gate gives its running requests back at once.

const none = () => undefined;
const reading = (five: number) => ({
  account: '1', machine: 'cloud-a1', reading_at: new Date().toISOString(),
  five_hour: { used_percentage: five, resets_at: new Date(Date.now() + 3600_000).toISOString() },
  seven_day: { used_percentage: 10, resets_at: new Date(Date.now() + 3 * 86400_000).toISOString() },
});

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu đang làm dở của đối tác' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  const batch = await dispatchBatch(env, none, Date.now(), undefined, 1, null, 'account-1');
  if (batch.state !== 'batch') throw new Error('expected a batch');
  return { env, id: made.id };
}

const row = (env: ReturnType<typeof testEnv>, id: number) =>
  env.DB.prepare('SELECT claimed_by, claim_account, status FROM requests WHERE id = ?').bind(id).first<{ claimed_by: string; claim_account: string; status: string }>();

describe('limit handover', () => {
  it('releases the claim and pass of a running request when its account passes the gate, and another account takes it', async () => {
    const { env, id } = await setup();
    expect((await row(env, id))?.claimed_by).toBe('cloud');
    expect(await ingestClaudeLimits(env, reading(95))).toEqual({ stored: true });
    expect(await row(env, id)).toMatchObject({ claimed_by: '', claim_account: '', status: 'in_progress' });
    const pass = await env.DB.prepare('SELECT revoked FROM cloud_passes WHERE request_id = ?').bind(id).first<{ revoked: number }>();
    expect(pass?.revoked).toBe(1);
    const event = await env.DB.prepare("SELECT kind FROM events WHERE request_id = ? AND kind = 'limit_handover'").bind(id).first();
    expect(event).not.toBeNull();
    const next = await dispatchBatch(env, none, Date.now(), undefined, 1, null, 'account-2');
    expect(next.state).toBe('batch');
  });

  it('keeps the request when the account is under its gate', async () => {
    const { env, id } = await setup();
    await ingestClaudeLimits(env, reading(40));
    expect((await row(env, id))?.claimed_by).toBe('cloud');
  });
});
