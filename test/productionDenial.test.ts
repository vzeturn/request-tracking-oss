import { afterEach, describe, expect, it, vi } from 'vitest';
import { briefSite, cloudBrief } from '../src/services/cloudBrief';
import { isProductionStep, productionStepName } from '../src/services/productionDenial';
import { createRequest } from '../src/services/requests';
import { recordSessionLog } from '../src/services/sessionLogs';
import { FEATURE, OWNER, ctxOf, testEnv } from './d1';

afterEach(() => vi.restoreAllMocks());

/** RT-1625: production steps leave the cloud session; a refused one is filed, the claim released, the request sent to the iMac. */
describe('production denial (RT-1625)', () => {
  it('names the step class and ignores other commands', () => {
    expect(isProductionStep('fly deploy --remote-only -a x')).toBe(true);
    expect(isProductionStep('pnpm db:migrate')).toBe(true);
    expect(isProductionStep('curl https://x')).toBe(false);
    expect(productionStepName('fly scale count 2')).toBe('fly scale');
    expect(productionStepName('pnpm db:migrate')).toBe('migration');
  });

  it('a refused fly deploy files permission_denied, frees the claim and marks the request for the iMac', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const env = testEnv();
    const made = await createRequest(ctxOf(env, OWNER), FEATURE);
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', claimed_by = 'cloud', claim_until = '2999-01-01T00:00:00Z', claim_account = 'account-2' WHERE id = ?")
      .bind(made.id).run();
    const code = 'RT-' + String(made.id).padStart(4, '0');
    await recordSessionLog(env, 'account-2', {
      source: 'lead', outcome: 'denied', request_code: code, signals: [{ kind: 'auto_mode_block', subject: 'Production Deploy', detail: 'fly deploy --remote-only' }],
    });
    expect(await env.DB.prepare('SELECT kind, subject FROM session_failures').first()).toEqual({ kind: 'permission_denied', subject: 'fly deploy' });
    expect(await env.DB.prepare('SELECT claimed_by, claim_account, requires_imac FROM requests WHERE id = ?').bind(made.id).first())
      .toEqual({ claimed_by: '', claim_account: '', requires_imac: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'claim_released'").bind(made.id).first()).toEqual({ n: 1 });
  });

  it('a non-production denial stays auto_mode_block and keeps the claim', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = testEnv();
    await recordSessionLog(env, 'account-2', { source: 'lead', outcome: 'denied', signals: [{ kind: 'auto_mode_block', subject: 'Undermining Oversight', detail: 'curl x' }] });
    expect(await env.DB.prepare('SELECT kind FROM session_failures').first()).toEqual({ kind: 'auto_mode_block' });
  });

  it('the cloud brief sends production steps to the iMac and no longer tells the session to fly deploy', () => {
    const pass = { mcp_url: 'https://x/mcp', token: 't', expires_at: 'e', secret_names: [] } as never;
    const brief = cloudBrief({ code: 'RT-0001', title: 'x', description: 'y' }, 'P', '', pass, briefSite({}));
    expect(brief).toContain('PRODUCTION STEPS ARE NOT RUN FROM THIS SESSION');
    expect(brief).not.toContain('fly deploy --remote-only');
  });
});
