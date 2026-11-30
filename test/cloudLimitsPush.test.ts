import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { testEnv } from './d1';

/** RT-0699: a cloud session pushes its own account's limits with its dispatch token. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const push = (env: Env, body: unknown, token: string) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request('https://rt.test/api/ingest/claude-limits', {
    method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  }), env, exec);
type Raw = { raw: { prepare: (s: string) => { all: () => unknown[] } } };
const query = (env: Env, sql: string): unknown[] => (env.DB as unknown as Raw).raw.prepare(sql).all();

const at = new Date(Date.now() - 60_000).toISOString();
const reading = {
  reading_at: at,
  five_hour: { used_percentage: 36, resets_at: '2026-11-22T14:10:00Z' },
  seven_day: { used_percentage: 5, resets_at: '2026-11-24T05:00:00Z' },
};

describe('POST /api/ingest/claude-limits with a dispatch token', () => {
  it('stores the reading for the token account and names the machine cloud-a<N>, whatever the body says', async () => {
    const env = testEnv({ CLOUD_DISPATCH_TOKEN: 'token-a1', CLOUD_DISPATCH_TOKEN_2: 'token-a2' } as never);
    const response = await push(env, { ...reading, account: '1', machine: 'spoof' }, 'token-a2');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ stored: true });
    expect(query(env, "SELECT account, machine, seven_day_pct FROM claude_accounts WHERE account = '2'"))
      .toEqual([{ account: '2', machine: 'cloud-a2', seven_day_pct: 5 }]);
    expect(query(env, "SELECT 1 FROM claude_accounts WHERE account = '1'")).toEqual([]);
  });

  it('refuses an unknown token', async () => {
    const env = testEnv({ CLOUD_DISPATCH_TOKEN: 'token-a1' } as never);
    expect((await push(env, reading, 'wrong')).status).toBe(401);
  });
});
