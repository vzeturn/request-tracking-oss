import { describe, expect, it, vi } from 'vitest';
import { AppError, type Env } from '../src/env';
import { callInspectTool } from '../src/mcp/inspect';
import type { ConsolePorts } from '../src/mcp/inspectConsoles';
import type { AccessReader } from '../src/services/accessPeople';
import { testEnv } from './d1';

/** RT-0455: access_config reads MFA and session settings of the Access organisation and console apps. */

type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const body = (result: unknown) => JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text);
const isError = (result: unknown) => (result as { isError?: boolean }).isError === true;

const ORG = {
  auth_domain: 'wnz0pp.0lou00l0r00000ss.0om', session_duration: '24h', name: 'secret-name',
  mfa_config: { allowed_authenticators: ['totp', 'biometrics', 'security_key'], mfa_disabled_for_users: false, session_duration: '12h', required_aaguids: 'x' },
};
const APPS = [
  {
    id: 'app-id-1', aud: 'aud-tag', name: 'PMS console', domain: 'pms.vendor.example', session_duration: '8h',
    policies: [{ id: 'p1', decision: 'allow', include: [{ email: { email: 'someone@example.com' } }] }],
    mfa_config: { allowed_authenticators: ['biometrics'], mfa_disabled_for_users: false, session_duration: '4h' },
  },
  { id: 'app-id-2', name: 'Check-In console', domain: 'checkin.vendor.example', session_duration: '24h' },
];
const reader = (organization: AccessReader['organization']): AccessReader => ({
  users: async () => [], apps: async () => APPS as never, organization, detail: async () => ({ sessions: null, lastSeen: null, failed: null }),
});
const env = () => testEnv({ CF_ACCOUNT_ID: 'acc', ACCESS_READ_TOKEN: 'read' } as Partial<Env>);
const run = (e: Env, args: Record<string, unknown>, ports: ConsolePorts) =>
  callInspectTool(e, 'access_config', args, undefined, undefined, undefined, undefined, ports);

describe('access_config (RT-0455)', () => {
  it('returns organisation and apps, and logs the read', async () => {
    const e = env();
    const out = body(await run(e, { id: 'RT-0455' }, { reader: reader(async () => ORG) }));
    expect(out.organization).toEqual({
      auth_domain: 'wnz0pp.0lou00l0r00000ss.0om', session_duration: '24h',
      mfa: { allowed_authenticators: ['totp', 'biometrics', 'security_key'], mfa_disabled_for_users: false, session_duration: '12h' },
    });
    expect(out.apps).toEqual([
      { name: 'PMS console', domain: 'pms.vendor.example', session_duration: '8h', mfa: { allowed_authenticators: ['biometrics'], mfa_disabled_for_users: false, session_duration: '4h' } },
      { name: 'Check-In console', domain: 'checkin.vendor.example', session_duration: '24h', mfa: null },
    ]);
    expect(raw(e).prepare("SELECT request_id, tool FROM inspect_reads").all()).toEqual([{ request_id: 455, tool: 'access_config' }]);
  });

  it('keeps the apps when the token cannot read the organisation, and logs the failure', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const forbidden = async () => { throw new AppError(502, 'ACCESS_UNAVAILABLE', 'x', { upstream_status: '403' }); };
    const out = body(await run(env(), { id: 'RT-0455' }, { reader: reader(forbidden) }));
    expect(out.organization).toEqual({ unavailable: 'token lacks Access: Organizations Read' });
    expect(out.apps).toHaveLength(2);
    expect(spy.mock.calls.some((c) => String(c[0]).includes('access_config_org_failed'))).toBe(true);
    spy.mockRestore();
  });

  it('filters by host', async () => {
    const out = body(await run(env(), { id: 'RT-0455', host: 'CheckIn.vendor.example' }, { reader: reader(async () => ORG) }));
    expect(out.apps.map((a: { name: string }) => a.name)).toEqual(['Check-In console']);
  });

  it('never exposes policies, ids or other fields', async () => {
    const text = JSON.stringify(body(await run(env(), { id: 'RT-0455' }, { reader: reader(async () => ORG) })));
    for (const leak of ['someone@example.com', 'app-id-1', 'aud-tag', 'policies', 'secret-name', 'required_aaguids']) expect(text).not.toContain(leak);
  });

  it('is an error when the apps cannot be read or Access is not configured', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing: AccessReader = { ...reader(async () => ORG), apps: async () => { throw new Error('502'); } };
    const down = await run(env(), { id: 'RT-0455' }, { reader: failing });
    expect(isError(down)).toBe(true);
    spy.mockRestore();
    const none = await run(testEnv(), { id: 'RT-0455' }, { reader: reader(async () => ORG) });
    expect(isError(none)).toBe(true);
    expect(body(none).code).toBe('UNAVAILABLE');
  });
});
