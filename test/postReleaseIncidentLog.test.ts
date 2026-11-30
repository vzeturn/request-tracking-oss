import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileIncident, type RollbackPlan } from '../src/services/postReleaseIncident';
import { testEnv } from './d1';

// Every side effect createRequest defers is awaited; a rejected one must be logged, not dropped (RT-1050 F review).
vi.mock('../src/live/publish', async (original) => ({
  ...(await original<typeof import('../src/live/publish')>()),
  publishLive: vi.fn(async () => { throw new Error('bus down'); }),
}));

afterEach(() => vi.restoreAllMocks());

describe('fileIncident side effects', () => {
  it('logs each rejected deferred result and still returns the filed incident', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = testEnv();
    const plan: RollbackPlan = { available: false, execute_by: 'deploying session or iMac', project_id: 'pad-order', from: { commit: 'b'.repeat(40), bundle_id: '' }, to: null, note: 'none', steps: [] };
    const watch = { id: 1, request_id: 1, project_id: 'pad-order', deploy_ref: 'b'.repeat(40), deploy_bundle_id: '', release_at: '2026-11-24T10:00:00.000Z' };
    const filed = await fileIncident(env, watch, plan, { reasons: ['probe failed'], probe_failures: [], sentry_issues: [] });
    expect(filed.reused).toBe(false);
    const lines = logged.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes('post_release_incident_side_effect_failed') && line.includes('bus down'))).toBe(true);
  });
});
