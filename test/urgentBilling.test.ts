import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { logWork } from '../src/services/work';
import { setSetting } from '../src/services/settings';
import { URGENT_MULTIPLIER_KEY, urgentMultiplier } from '../src/services/urgentBilling';
import { AGENT, FEATURE, ctxOf, testEnv } from './d1';

// Owner 2026-11-29: urgent work is billed at 1.2x the hourly rate to make up for the extra effort.
describe('urgent billing multiplier', () => {
  const logged = async (request: Record<string, unknown>, extra: Record<string, unknown> = {}, setting?: string) => {
    const env = testEnv(); const agent = ctxOf(env, AGENT);
    if (setting !== undefined) await setSetting(env, URGENT_MULTIPLIER_KEY, setting, '2026-11-29T00:00:00Z');
    const made = await createRequest(agent, { ...FEATURE, ...request }, { ownerDirect: true });
    await logWork(agent, { request_id: made.id, kind: 'labor', description: 'Làm và kiểm thử', hours: 1.5, month: '2026-11', ...extra });
    return (await getRequest(agent, made.id)).work_logs[0]!;
  };

  it('bills an urgent request at 1.2x the hourly rate by default', async () => {
    expect((await logged({ priority: 'urgent' })).amount_vnd).toBe(630000);
  });

  it('keeps the plain rate for a non-urgent request', async () => {
    expect((await logged({ priority: 'high' })).amount_vnd).toBe(525000);
  });

  it('treats a blocker bug as urgent', async () => {
    expect((await logged({ type: 'bug', priority: 'normal', severity: 'blocker' })).amount_vnd).toBe(630000);
  });

  it('uses the runtime setting, and 1 turns the surcharge off', async () => {
    expect((await logged({ priority: 'urgent' }, {}, '1.5')).amount_vnd).toBe(787500);
    expect((await logged({ priority: 'urgent' }, {}, '1')).amount_vnd).toBe(525000);
  });

  it('never applies to an amount given explicitly', async () => {
    expect((await logged({ priority: 'urgent' }, { amount_vnd: 400000 })).amount_vnd).toBe(400000);
  });

  it('falls back to 1.2 for a missing, invalid or out-of-range setting', () => {
    for (const raw of ['', 'abc', '0.5', '-2', '5']) expect(urgentMultiplier(raw)).toBe(1.2);
    expect(urgentMultiplier(' 1.3 ')).toBe(1.3);
  });
});
