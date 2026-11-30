import { describe, expect, it, vi } from 'vitest';
import { fireText } from '../src/services/firePrompt';
import { routineRuntime } from '../src/services/sessionRuntime';
import { cloudSecrets, secretNames, setCloudKit } from '../src/services/cloudPass';
import { createRequest } from '../src/services/requests';
import { AGENT, FEATURE, PARTNER, ctxOf, testEnv } from './d1';

const base = { name: 'account-1' as const, url: 'https://x.test/fire', token: 't', plan: 'max' as const, sessions: 1, fires: 1 };

describe('hub address in the fire text (RT-1700)', () => {
  it('hands the copied template lead.sh the hub address, only when it is a plain https origin', () => {
    expect(fireText({ ...base, dispatchToken: 'abc', hub: 'https://hub.example.test/' })).toContain("RT_DISPATCH_TOKEN='abc' RT_HUB='https://hub.example.test' bash");
    expect(fireText({ ...base, dispatchToken: 'abc', hub: 'https://hub.example.test' })).toContain("sed -i 's|__RT_PUBLIC_URL__|https://hub.example.test|g' /tmp/rt-lead.sh");
    expect(fireText({ ...base, dispatchToken: 'abc', hub: "https://x'; rm -rf /" })).not.toContain('RT_HUB');
    expect(fireText({ ...base, dispatchToken: 'abc' })).not.toContain('RT_HUB');
  });
});

describe('per-session fire text (RT-0860)', () => {
  it('names the request, project and repo and hands lead.sh the project', () => {
    const text = fireText({ ...base, dispatchToken: 'abc', lean: true,
      wakeFor: { id: 860, project_id: 'request-tracking', github: 'example-org/request-tracking', toolchain: 'web' } })!;
    expect(text.split('\n')[0]).toBe('RT_DISPATCH_TOKEN=abc'); // older saved prompts still find the key
    expect(text).toContain('RT-0860 (project request-tracking, repo example-org/request-tracking, toolchain web, lean profile)');
    expect(text).toContain("RT_DISPATCH_TOKEN='abc' RT_PROJECT='request-tracking' bash /tmp/rt-lead.sh");
    // RT-1700: the script is copied from the checked-out hub repo; a download command is denied by the classifier.
    expect(text).toContain('cp web/public/cloud/lead.sh /tmp/rt-lead.sh &&');
    expect(text).not.toMatch(/curl/);
  });

  it('a wake for no request asks generally; an unsafe project id is left out', () => {
    const general = fireText({ ...base, dispatchToken: 'abc' })!;
    expect(general).not.toContain('RT_PROJECT');
    expect(general).toContain("the account's next work");
    const odd = fireText({ ...base, dispatchToken: 'abc', wakeFor: { id: 1, project_id: "x'; rm -rf /", github: 'a/b', toolchain: '' } })!;
    expect(odd).not.toContain('rm -rf');
    expect(fireText(base)).toBeNull();
    expect(() => fireText({ ...base, dispatchToken: "a'b" })).toThrow(/shell/);
  });

  it('the routine runtime sends it as the fire text', async () => {
    let sent = '';
    const fetcher = (async (_url: unknown, init?: RequestInit) => { sent = String(init?.body); return new Response('{}'); }) as typeof fetch;
    await routineRuntime(fetcher).wake!({ ...base, dispatchToken: 'abc' });
    expect((JSON.parse(sent) as { text: string }).text).toMatch(/^RT_DISPATCH_TOKEN=abc\n/);
    await routineRuntime(fetcher).wake!(base);
    expect(sent).toBe('{}');
  });
});

describe('cloud_secrets names filter (RT-1067)', () => {
  it('returns only the asked names plus missing; without names the whole kit, as before', async () => {
    const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1))) } as never);
    await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, created_at) VALUES ('request-tracking', 'RT', 'sr', '2026-01-01')").run();
    await setCloudKit(ctxOf(env, AGENT), 'request-tracking', { GH_TOKEN: 'keyring-gh' });
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', { FLY_API_TOKEN: 'fly', CF_TOKEN: 'cf', DB_URL: 'db' });
    const pda = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, project_id: 'pad-order' });
    const log = vi.spyOn(console, 'log');
    expect(await cloudSecrets(env, pda.id as number, '', secretNames(['FLY_API_TOKEN', 'GH_TOKEN', 'NOPE'])))
      .toEqual({ secrets: { FLY_API_TOKEN: 'fly', GH_TOKEN: 'keyring-gh' }, missing: ['NOPE'] });
    const read = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('cloud_kit_read'))!;
    expect((JSON.parse(read) as { names: string[] }).names).toEqual(['FLY_API_TOKEN', 'GH_TOKEN']);
    log.mockRestore();
    expect((await cloudSecrets(env, pda.id as number)).secrets).toEqual({ FLY_API_TOKEN: 'fly', CF_TOKEN: 'cf', DB_URL: 'db', GH_TOKEN: 'keyring-gh' });
  });

  it('rejects a malformed names filter', () => {
    expect(secretNames(undefined)).toBeUndefined();
    expect(() => secretNames([])).toThrow(/names must be/);
    expect(() => secretNames('FLY')).toThrow(/names must be/);
    expect(() => secretNames(['bad name'])).toThrow(/names must be/);
    expect(secretNames(['A', 'A', 'B'])).toEqual(['A', 'B']);
  });
});

describe('GH_TOKEN for every kit (RT-0860)', () => {
  it('a kit without GH_TOKEN gets only the keyring kit\'s GH_TOKEN; its own wins', async () => {
    const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1))) } as never);
    await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, created_at) VALUES ('request-tracking', 'RT', 'sr', '2026-01-01')").run();
    await setCloudKit(ctxOf(env, AGENT), 'request-tracking', { GH_TOKEN: 'keyring-gh', OTHER_KEY: 'keyring-only' });
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', { FLY_API_TOKEN: 'fly' });
    const pda = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, project_id: 'pad-order' });
    expect((await cloudSecrets(env, pda.id as number)).secrets).toEqual({ FLY_API_TOKEN: 'fly', GH_TOKEN: 'keyring-gh' });
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', { GH_TOKEN: 'own-gh' });
    expect((await cloudSecrets(env, pda.id as number)).secrets).toEqual({ GH_TOKEN: 'own-gh' });
  });
});
