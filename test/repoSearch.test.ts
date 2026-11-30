import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { callRepoTool } from '../src/services/repoTools';
import { KEYRING_PROJECT } from '../src/services/capabilityAutoSupply';
import { mergeKitSecrets } from '../src/services/cloudPass';
import { testEnv } from './d1';

/** RT-0859: repo_tree and repo_search, with a hand-written GitHub. */

const body = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0]!.text);
const isError = (result: unknown) => (result as { isError?: boolean }).isError === true;

async function setup(): Promise<Env> {
  const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES (?, 'RT', 'sr', '', '', 1, 100, '2026-11-01T00:00:00.000Z')").bind(KEYRING_PROJECT).run();
  await mergeKitSecrets(env, KEYRING_PROJECT, { GH_TOKEN: 'tok' }, 'test');
  return env;
}

function fake() {
  const urls: string[] = [];
  const accepts: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    accepts.push(new Headers(init?.headers).get('accept') ?? '');
    if (url.includes('/git/trees/')) {
      return Response.json({ truncated: false, tree: [
        { path: 'src', type: 'tree' }, { path: 'src/pay.ts', type: 'blob' }, { path: 'src/.env', type: 'blob' },
        { path: 'deploy/secrets/k.json', type: 'blob' }, { path: 'README.md', type: 'blob' }, { path: 'vendor', type: 'commit' },
      ] });
    }
    if (url.includes('/search/code')) {
      return Response.json({ total_count: 2, items: [
        { path: 'src/pay.ts', text_matches: [{ fragment: 'function refund() { const password=hunter2abc }' }] },
        { path: 'config/.env', text_matches: [{ fragment: 'x' }] },
      ] });
    }
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  return { fetcher, urls, accepts };
}

describe('repo_tree', () => {
  it('lists paths without secret-looking ones, directories marked, under a path when asked', async () => {
    const env = await setup();
    const gh = fake();
    const all = body(await callRepoTool(env, 'repo_tree', { project: 'pad-order' }, gh.fetcher));
    expect(all.paths).toEqual(['src/', 'src/pay.ts', 'README.md']);
    expect(gh.urls[0]).toBe('https://api.github.com/repos/example-org/acme-pad-order/git/trees/HEAD?recursive=1');
    const sub = body(await callRepoTool(env, 'repo_tree', { project: 'pad-order', path: 'src', ref: 'v1.2' }, gh.fetcher));
    expect(sub.paths).toEqual(['src/pay.ts']);
    expect(gh.urls[1]).toContain('/git/trees/v1.2?recursive=1');
  });
  it('refuses a bad path or ref without calling GitHub', async () => {
    const env = await setup();
    const gh = fake();
    expect(isError(await callRepoTool(env, 'repo_tree', { project: 'pad-order', path: '../x' }, gh.fetcher))).toBe(true);
    expect(isError(await callRepoTool(env, 'repo_tree', { project: 'pad-order', ref: 'a..b' }, gh.fetcher))).toBe(true);
    expect(gh.urls).toEqual([]);
  });
});

describe('repo_search', () => {
  it('searches only the project repository, with matches redacted and secret paths left out', async () => {
    const env = await setup();
    const gh = fake();
    const found = body(await callRepoTool(env, 'repo_search', { project: 'pad-order', query: 'refund language:ts', limit: 5 }, gh.fetcher));
    expect(found.items.map((i: { path: string }) => i.path)).toEqual(['src/pay.ts']);
    expect(JSON.stringify(found)).not.toContain('hunter2abc');
    const url = new URL(gh.urls[0]!);
    expect(url.pathname).toBe('/search/code');
    expect(url.searchParams.get('q')).toBe('refund language:ts repo:example-org/acme-pad-order');
    expect(url.searchParams.get('per_page')).toBe('5');
    expect(gh.accepts[0]).toBe('application/vnd.github.text-match+json');
  });
  it('refuses a query that would move the scope, or none at all', async () => {
    const env = await setup();
    const gh = fake();
    expect(isError(await callRepoTool(env, 'repo_search', { project: 'pad-order', query: 'x repo:other/secret' }, gh.fetcher))).toBe(true);
    expect(isError(await callRepoTool(env, 'repo_search', { project: 'pad-order', query: 'org:acme token' }, gh.fetcher))).toBe(true);
    expect(isError(await callRepoTool(env, 'repo_search', { project: 'pad-order', query: '' }, gh.fetcher))).toBe(true);
    expect(gh.urls).toEqual([]);
  });
});
