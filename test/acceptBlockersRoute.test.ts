import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { testEnv } from './d1';

// RT-1473: the owner page /acceptance reads GET /api/acceptance-blockers; staff only, never a partner.

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const fetchWorker = (env: Env, path: string, who: string): Promise<Response> =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, { headers: { 'X-Dev-User': who } }), env, exec);
type Raw = { exec: (sql: string) => void };

function devEnv(): Env {
  const env = testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com' });
  (env.DB as unknown as { raw: Raw }).raw.exec(`INSERT INTO users (email, name, org, role, active, created_at) VALUES
    ('an@acme.example', 'An', 'acme', 'partner', 1, '2026-11-01T00:00:00Z')`);
  return env;
}

describe('GET /api/acceptance-blockers', () => {
  it('answers the owner with the blocker report and refuses a partner', async () => {
    const env = devEnv();
    const owner = await fetchWorker(env, '/api/acceptance-blockers', 'owner@example.com');
    expect(owner.status).toBe(200);
    expect(Array.isArray(await owner.json())).toBe(true);
    const partner = await fetchWorker(env, '/api/acceptance-blockers', 'an@acme.example');
    expect(partner.status).toBe(403);
  });
});
