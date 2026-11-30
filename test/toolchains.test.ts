import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { fireTargets, type FireTarget } from '../src/services/accountLanes';
import { listProjects, saveProject } from '../src/services/admin';
import {
  isToolchain, nextWake, parseToolchain, projectToolchain, routineFor, TOOLCHAINS, wakeFields,
} from '../src/services/toolchains';
import { TOOLS } from '../src/mcp/tools';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// RT-0667 (ADR 0108): one routine per toolchain on each Claude account, picked by the toolchain of the waiting work,
// with the account's general routine as the fallback.

const GENERAL = {
  ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one',
  ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two',
};
const env = (over: Record<string, string> = {}): Env => testEnv({ ...GENERAL, ...over } as never);
const target = (e: Env, name: string): FireTarget => {
  const found = fireTargets(e).find((t) => t.name === name);
  if (!found) throw new Error(`no fire target ${name}`);
  return found;
};

describe('toolchain names', () => {
  it('knows exactly web, dotnet, flutter and go', () => {
    expect(TOOLCHAINS).toEqual(['web', 'dotnet', 'flutter', 'go']);
    for (const name of TOOLCHAINS) expect(isToolchain(name)).toBe(true);
    for (const other of ['', 'rust', 'DOTNET', ' go', null, undefined, 3]) expect(isToolchain(other)).toBe(false);
  });

  it('parses a given value: trimmed and lower-cased, "" clears, anything else is refused (null)', () => {
    expect(parseToolchain(' DotNet ')).toBe('dotnet');
    expect(parseToolchain('')).toBe('');
    expect(parseToolchain('  ')).toBe('');
    expect(parseToolchain('rust')).toBeNull();
    expect(parseToolchain(undefined)).toBeNull();
    expect(parseToolchain(1)).toBeNull();
  });
});

describe('routineFor', () => {
  it('wakes the toolchain routine of account 1 from ROUTINE_FIRE_URL_<TC> and ROUTINE_FIRE_TOKEN_<TC>', () => {
    const e = env({ ROUTINE_FIRE_URL_DOTNET: 'https://api.test/dotnet-1', ROUTINE_FIRE_TOKEN_DOTNET: 'd1' });
    expect(routineFor(e, target(e, 'account-1'), 'dotnet')).toMatchObject({
      name: 'account-1', url: 'https://api.test/dotnet-1', token: 'd1', toolchain: 'dotnet', plan: 'max',
    });
  });

  it('reads the routine of account n from the _<n> suffix, never from another account\'s names', () => {
    const e = env({ ROUTINE_FIRE_URL_GO: 'https://api.test/go-1', ROUTINE_FIRE_TOKEN_GO: 'g1' });
    // Account 2 has no ROUTINE_FIRE_URL_GO_2: account 1's go routine does not stand in for it.
    expect(routineFor(e, target(e, 'account-2'), 'go')).toMatchObject({ url: 'https://api.test/fire-2', token: 'two', toolchain: '' });
    const both = env({ ROUTINE_FIRE_URL_GO_2: 'https://api.test/go-2', ROUTINE_FIRE_TOKEN_GO_2: 'g2' });
    expect(routineFor(both, target(both, 'account-2'), 'go')).toMatchObject({ url: 'https://api.test/go-2', token: 'g2', toolchain: 'go' });
    expect(routineFor(both, target(both, 'account-1'), 'go')).toMatchObject({ url: 'https://api.test/fire-1', toolchain: '' });
  });

  it('falls back to the general routine when the URL or the token is missing, the toolchain is empty or unknown', () => {
    const urlOnly = env({ ROUTINE_FIRE_URL_WEB: 'https://api.test/web-1' });
    expect(routineFor(urlOnly, target(urlOnly, 'account-1'), 'web')).toMatchObject({ url: 'https://api.test/fire-1', token: 'one', toolchain: '' });
    const tokenOnly = env({ ROUTINE_FIRE_TOKEN_WEB: 'w1' });
    expect(routineFor(tokenOnly, target(tokenOnly, 'account-1'), 'web')).toMatchObject({ url: 'https://api.test/fire-1', toolchain: '' });
    const set = env({ ROUTINE_FIRE_URL_WEB: 'https://api.test/web-1', ROUTINE_FIRE_TOKEN_WEB: 'w1' });
    expect(routineFor(set, target(set, 'account-1'), '')).toMatchObject({ url: 'https://api.test/fire-1', toolchain: '' });
    expect(routineFor(set, target(set, 'account-1'), 'rust')).toMatchObject({ url: 'https://api.test/fire-1', toolchain: '' });
  });

  it('labels a wake with the toolchain it was for and whether the general routine stood in', () => {
    const e = env({ ROUTINE_FIRE_URL_FLUTTER: 'https://api.test/flutter-1', ROUTINE_FIRE_TOKEN_FLUTTER: 'f1' });
    const one = target(e, 'account-1');
    expect(wakeFields('flutter', routineFor(e, one, 'flutter'))).toEqual({ toolchain: 'flutter', fallback: false });
    expect(wakeFields('go', routineFor(e, one, 'go'))).toEqual({ toolchain: 'go', fallback: true });
    expect(wakeFields('', routineFor(e, one, ''))).toEqual({ toolchain: '', fallback: false });
  });

  it('hands each wake of a round the next request no earlier wake was for', () => {
    const queue = [{ id: 7, toolchain: 'dotnet' }, { id: 3, toolchain: '' }, { id: 9, toolchain: 'go' }];
    expect(nextWake(queue, new Set())).toEqual({ id: 7, toolchain: 'dotnet' });
    expect(nextWake(queue, new Set([7]))).toEqual({ id: 3, toolchain: '' });
    expect(nextWake(queue, new Set([7, 3, 9]))).toBeNull();
  });
});

describe('project toolchain in save_project and project reads', () => {
  it('sets, keeps when left out, clears with "" and refuses an unknown toolchain', async () => {
    const e = testEnv();
    const owner = ctxOf(e, OWNER);
    const saved = await saveProject(owner, { id: 'pad-order', name: 'Acme PDA Order', org: 'acme', toolchain: 'dotnet' });
    expect(saved.find((p) => p.id === 'pad-order')).toMatchObject({ toolchain: 'dotnet' });
    expect(await projectToolchain(e, 'pad-order')).toBe('dotnet');
    await saveProject(owner, { id: 'pad-order', name: 'Acme PDA Order', org: 'acme', description: 'kept' });
    expect(await projectToolchain(e, 'pad-order')).toBe('dotnet');
    await expect(saveProject(owner, { id: 'pad-order', name: 'Acme PDA Order', org: 'acme', toolchain: 'rust' }))
      .rejects.toMatchObject({ fields: { toolchain: expect.any(String) } });
    expect(await projectToolchain(e, 'pad-order')).toBe('dotnet');
    await saveProject(owner, { id: 'pad-order', name: 'Acme PDA Order', org: 'acme', toolchain: '' });
    expect(await projectToolchain(e, 'pad-order')).toBe('');
    // A new project without one starts with none.
    await saveProject(owner, { id: 'new-one', name: 'New one', org: 'sr' });
    expect(await projectToolchain(e, 'new-one')).toBe('');
    expect(await projectToolchain(e, 'missing')).toBe('');
  });

  it('is returned to the owner and the agent, not to a partner', async () => {
    const e = testEnv();
    await saveProject(ctxOf(e, OWNER), { id: 'pad-order', name: 'Acme PDA Order', org: 'acme', toolchain: 'web' });
    expect((await listProjects(ctxOf(e, AGENT), true)).find((p) => p.id === 'pad-order')).toMatchObject({ toolchain: 'web' });
    expect((await listProjects(ctxOf(e, OWNER))).find((p) => p.id === 'site-backup')).toMatchObject({ toolchain: '' });
    expect((await listProjects(ctxOf(e, PARTNER))).find((p) => p.id === 'pad-order')).not.toHaveProperty('toolchain');
    // RT-1076: the iMac watcher reads github to leave cloud-workable projects to the cloud; partners never see it.
    expect(typeof (await listProjects(ctxOf(e, AGENT), true)).find((p) => p.id === 'pad-order')?.github).toBe('string');
    expect((await listProjects(ctxOf(e, PARTNER))).find((p) => p.id === 'pad-order')).not.toHaveProperty('github');
  });

  it('is offered by the save_project MCP tool with its allowed values', async () => {
    const tool = TOOLS.find((t) => t.name === 'save_project');
    const schema = tool?.inputSchema as { properties: Record<string, { enum?: string[] }> } | undefined;
    expect(schema?.properties.toolchain?.enum).toEqual(['', 'web', 'dotnet', 'flutter', 'go']);
    const e = testEnv();
    await tool?.run(ctxOf(e, AGENT), { id: 'site-backup', name: 'sitebackup', org: 'sr', toolchain: 'go' });
    expect(await projectToolchain(e, 'site-backup')).toBe('go');
  });
});
