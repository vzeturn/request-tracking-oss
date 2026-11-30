import { afterEach, describe, expect, it, vi } from 'vitest';
import { setCloudKit } from '../src/services/cloudPass';
import { relayArchive, relayMerge, relayPullRequest, relayPush, relayReady } from '../src/services/gitRelay';
import { AGENT, OWNER, ctxOf, testEnv } from './d1';

/** RT-0860: cloud sessions write to GitHub through the hub, since the sandbox proxy refuses git writes. */
const SHA = 'a'.repeat(40);

async function setup() {
  const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order', active = 1 WHERE id = 'pad-order'").run();
  await setCloudKit(ctxOf(env, AGENT), 'pad-order', { GH_TOKEN: 'tok' });
  return env;
}

interface Seen { method: string; path: string; body: Record<string, unknown> | null; auth: string }

function fakeGitHub(routes: Record<string, (body: Record<string, unknown> | null) => [number, unknown]>): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const path = url.replace('https://api.github.com', '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    seen.push({ method, path, body, auth: String((init.headers as Record<string, string>).Authorization) });
    const key = Object.keys(routes).find((k) => `${method} ${path}`.startsWith(k));
    const [status, json] = key ? routes[key]!(body) : [500, { message: 'unexpected' }];
    return new Response(JSON.stringify(json), { status });
  }));
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

it('writes to a secondary repo named in git_relay_extra_repos with the owning project\'s token, and refuses unnamed ones (RT-1625)', async () => {
  const env = await setup();
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('git_relay_extra_repos', ?, '2026-11-29T00:00:00Z')")
    .bind(JSON.stringify({ 'example-org/devlibrary': 'pad-order' })).run();
  const seen = fakeGitHub({
    [`GET /repos/example-org/devlibrary/git/commits/${SHA}`]: () => [200, { tree: { sha: 'bt' } }],
    'POST /repos/example-org/devlibrary/git/blobs': () => [201, { sha: 'b1' }],
    'POST /repos/example-org/devlibrary/git/trees': () => [201, { sha: 't1' }],
    'POST /repos/example-org/devlibrary/git/commits': () => [201, { sha: 'd'.repeat(40) }],
    'PATCH /repos/example-org/devlibrary/git/refs/heads/cloud/x': () => [200, {}],
  });
  const files = [{ path: 'a.md', content_b64: btoa('x') }];
  expect((await relayPush(env, { repo: 'example-org/devlibrary', branch: 'cloud/x', base_sha: SHA, message: 'm', files })).files).toBe(1);
  expect(seen.every((s) => s.auth === 'Bearer tok')).toBe(true);
  await expect(relayPush(env, { repo: 'example-org/other', branch: 'cloud/x', base_sha: SHA, message: 'm', files })).rejects.toThrow(/not the repo/);
});

it('refuses writes to a read-only secondary repo (RT-1626)', async () => {
  const env = await setup();
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('git_relay_extra_repos', ?, '2026-11-30T00:00:00Z')")
    .bind(JSON.stringify({ 'example-org/docs': { project: 'pad-order', read_only: true } })).run();
  const seen = fakeGitHub({});
  const files = [{ path: 'a.md', content_b64: btoa('x') }];
  await expect(relayPush(env, { repo: 'example-org/docs', branch: 'cloud/x', base_sha: SHA, message: 'm', files })).rejects.toThrow(/read-only secondary repo/);
  expect(seen).toEqual([]);
});

describe('git relay', () => {
  it('writes one commit with the changed and deleted files on the cloud branch, creating the branch when missing', async () => {
    const env = await setup();
    const seen = fakeGitHub({
      [`GET /repos/example-org/acme-pad-order/git/commits/${SHA}`]: () => [200, { tree: { sha: 'basetree' } }],
      'POST /repos/example-org/acme-pad-order/git/blobs': () => [201, { sha: 'blob1' }],
      'POST /repos/example-org/acme-pad-order/git/trees': () => [201, { sha: 'tree1' }],
      'POST /repos/example-org/acme-pad-order/git/commits': () => [201, { sha: 'c'.repeat(40) }],
      'PATCH /repos/example-org/acme-pad-order/git/refs/heads/cloud/rt-0832': () => [422, { message: 'Reference does not exist' }],
      'POST /repos/example-org/acme-pad-order/git/refs': () => [201, {}],
    });
    const out = await relayPush(env, {
      repo: 'example-org/acme-pad-order', branch: 'cloud/rt-0832', base_sha: SHA, message: 'feat: x',
      files: [{ path: 'src/a.ts', content_b64: btoa('hi'), mode: '100755' }, { path: 'old.txt', deleted: true }],
    });
    expect(out).toEqual({ commit: 'c'.repeat(40), branch: 'cloud/rt-0832', files: 2 });
    const tree = seen.find((s) => s.path.endsWith('/git/trees'))!.body!;
    expect(tree).toEqual({ base_tree: 'basetree', tree: [
      { path: 'src/a.ts', mode: '100755', type: 'blob', sha: 'blob1' },
      { path: 'old.txt', mode: '100644', type: 'blob', sha: null },
    ] });
    expect(seen.find((s) => s.method === 'POST' && s.path.endsWith('/git/commits'))!.body).toMatchObject({ parents: [SHA], tree: 'tree1' });
    expect(seen.at(-1)!.body).toEqual({ ref: 'refs/heads/cloud/rt-0832', sha: 'c'.repeat(40) });
    expect(seen.every((s) => s.auth === 'Bearer tok')).toBe(true);
  });

  it('streams the default branch head as a tarball for the code runner, the token staying in the hub (RT-1523)', async () => {
    const env = await setup();
    const seen = fakeGitHub({
      'GET /repos/example-org/acme-pad-order/git/ref/heads/main': () => [200, { object: { sha: SHA } }],
      [`GET /repos/example-org/acme-pad-order/tarball/${SHA}`]: () => [200, { tar: true }],
      'GET /repos/example-org/acme-pad-order': () => [200, { default_branch: 'main' }],
    });
    const out = await relayArchive(env, 'example-org/acme-pad-order');
    expect({ sha: out.sha, branch: out.branch }).toEqual({ sha: SHA, branch: 'main' });
    expect(await new Response(out.body).json()).toEqual({ tar: true });
    expect(seen.map((s) => s.path)).toEqual(['/repos/example-org/acme-pad-order', '/repos/example-org/acme-pad-order/git/ref/heads/main', `/repos/example-org/acme-pad-order/tarball/${SHA}`]);
    expect(seen.every((s) => s.auth === 'Bearer tok')).toBe(true);
    await expect(relayArchive(env, 'someone/else')).rejects.toThrow();
  });

  it('uses the GH_TOKEN of the shared kit when neither the project nor the keyring kit holds one (RT-1314)', async () => {
    const env = await setup();
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', { OTHER: 'x' });
    await setCloudKit(ctxOf(env, OWNER), '_shared', { GH_TOKEN: 'shared-tok' });
    const seen = fakeGitHub({ 'GET /repos/example-org/acme-pad-order/pulls': () => [200, [{ number: 7, html_url: 'u', state: 'open' }]] });
    await relayPullRequest(env, { repo: 'example-org/acme-pad-order', branch: 'cloud/rt-1314', title: 't', body: 'b' }).catch(() => undefined);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.auth === 'Bearer shared-tok')).toBe(true);
  });

  it('answers NO_GH_TOKEN when no kit layer holds GH_TOKEN', async () => {
    const env = await setup();
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', { OTHER: 'x' });
    fakeGitHub({});
    await expect(relayPullRequest(env, { repo: 'example-org/acme-pad-order', branch: 'cloud/rt-1314', title: 't', body: 'b' }))
      .rejects.toThrow(/GH_TOKEN/);
  });

  it('refuses repos of no active project, branches outside cloud/ and unsafe paths before calling GitHub', async () => {
    const env = await setup();
    const seen = fakeGitHub({});
    const file = [{ path: 'a', content_b64: 'aA==' }];
    await expect(relayPush(env, { repo: 'evil/repo', branch: 'cloud/x', base_sha: SHA, message: 'm', files: file })).rejects.toThrow(/not the repo/);
    await expect(relayPush(env, { repo: 'example-org/acme-pad-order', branch: 'master', base_sha: SHA, message: 'm', files: file })).rejects.toThrow(/cloud/);
    await expect(relayPush(env, { repo: 'example-org/acme-pad-order', branch: 'cloud/x', base_sha: SHA, message: 'm', files: [{ path: '../x', content_b64: '' }] }))
      .rejects.toThrow(/bad path/);
    expect(seen).toHaveLength(0);
  });

  it('returns the open pull request of the branch instead of opening a second one', async () => {
    const env = await setup();
    fakeGitHub({ 'GET /repos/example-org/acme-pad-order/pulls?state=open': () => [200, [{ number: 7, html_url: 'u7', state: 'open' }]] });
    expect(await relayPullRequest(env, { repo: 'example-org/acme-pad-order', branch: 'cloud/rt-0832', title: 't' }))
      .toEqual({ number: 7, url: 'u7', existed: true });
  });

  it('merges only pull requests of cloud branches, with a merge commit, and deletes the branch', async () => {
    const env = await setup();
    const seen = fakeGitHub({
      'GET /repos/example-org/acme-pad-order/pulls/9': () => [200, { number: 9, head: { ref: 'cloud/rt-0832' } }],
      'PUT /repos/example-org/acme-pad-order/pulls/9/merge': () => [200, { merged: true, sha: 'm'.repeat(40) }],
      'DELETE /repos/example-org/acme-pad-order/git/refs/heads/cloud/rt-0832': () => [204, {}],
      'GET /repos/example-org/acme-pad-order/pulls/10': () => [200, { number: 10, head: { ref: 'feature/x' } }],
    });
    expect(await relayMerge(env, { repo: 'example-org/acme-pad-order', number: 9 })).toEqual({ merged: true, sha: 'm'.repeat(40) });
    expect(seen.find((s) => s.method === 'PUT')!.body).toEqual({ merge_method: 'merge' });
    expect(seen.some((s) => s.method === 'DELETE')).toBe(true);
    await expect(relayMerge(env, { repo: 'example-org/acme-pad-order', number: 10 })).rejects.toThrow(/cloud/);
  });

  it('marks a draft pull request of a cloud branch ready through GraphQL, and leaves ready or foreign ones alone', async () => {
    const env = await setup();
    const seen = fakeGitHub({
      'GET /repos/example-org/acme-pad-order/pulls/11': () => [200, { number: 11, draft: true, node_id: 'PR_x', head: { ref: 'cloud/rt-0917' } }],
      'POST /graphql': () => [200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } }],
      'GET /repos/example-org/acme-pad-order/pulls/12': () => [200, { number: 12, draft: false, node_id: 'PR_y', head: { ref: 'cloud/rt-1' } }],
      'GET /repos/example-org/acme-pad-order/pulls/13': () => [200, { number: 13, draft: true, node_id: 'PR_z', head: { ref: 'feature/x' } }],
    });
    expect(await relayReady(env, { repo: 'example-org/acme-pad-order', number: 11 })).toEqual({ number: 11, ready: true, was_draft: true });
    expect((seen.find((s) => s.path === '/graphql')!.body as { variables: unknown }).variables).toEqual({ id: 'PR_x' });
    expect(await relayReady(env, { repo: 'example-org/acme-pad-order', number: 12 })).toEqual({ number: 12, ready: true, was_draft: false });
    expect(seen.filter((s) => s.path === '/graphql')).toHaveLength(1);
    await expect(relayReady(env, { repo: 'example-org/acme-pad-order', number: 13 })).rejects.toThrow(/cloud/);
  });

  it('surfaces GraphQL errors returned with HTTP 200 when marking ready', async () => {
    const env = await setup();
    fakeGitHub({
      'GET /repos/example-org/acme-pad-order/pulls/14': () => [200, { number: 14, draft: true, node_id: 'PR_e', head: { ref: 'cloud/rt-2' } }],
      'POST /graphql': () => [200, { errors: [{ message: 'forbidden' }] }],
    });
    await expect(relayReady(env, { repo: 'example-org/acme-pad-order', number: 14 })).rejects.toThrow(/did not mark/);
  });
});
