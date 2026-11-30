import { describe, expect, it } from 'vitest';
import { KEYRING_PROJECT } from '../src/services/capabilityAutoSupply';
import { mergeKitSecrets } from '../src/services/cloudPass';
import { runGithubKnowledge } from '../src/services/githubKnowledge';
import { readKnowledge } from '../src/services/knowledge';
import { testEnv } from './d1';

const SHA = 'a'.repeat(40);
const NOW = Date.parse('2026-11-21T10:05:00.000Z');

const FILES: Record<string, string> = {
  'CLAUDE.md': 'Project rules. Deploy token: abc123secret and home /Users/dev/Projects/x',
  'README.md': 'Readme text',
};
const TREE = {
  tree: [
    { path: 'README.md', type: 'blob' }, { path: 'CLAUDE.md', type: 'blob' },
    { path: 'src', type: 'tree' }, { path: 'src/app', type: 'tree' }, { path: 'src/app/a.ts', type: 'blob' }, { path: 'src/b.ts', type: 'blob' },
    { path: 'node_modules', type: 'tree' }, { path: 'node_modules/x.js', type: 'blob' },
    { path: 'docs/adr/0001-first-decision.md', type: 'blob' },
  ],
};

function fakeGithub(sha = SHA) {
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    const path = url.replace('https://api.github.com/repos/example-org/acme-pad-order', '');
    if (path === '') return Response.json({ default_branch: 'main' });
    if (path === '/commits/main') return Response.json({ sha });
    if (path.startsWith('/git/trees/')) return Response.json(TREE);
    if (path.startsWith('/commits?')) return Response.json([{ commit: { message: 'fix: one\n\nbody', author: { date: '2026-11-20T01:00:00Z' } } }]);
    if (path.startsWith('/contents/')) {
      const file = path.slice('/contents/'.length).split('?')[0]!;
      return file in FILES ? new Response(FILES[file]) : new Response('missing', { status: 404 });
    }
    return new Response('?', { status: 500 });
  }) as typeof fetch;
  return { fetcher, calls, contentCalls: () => calls.filter((c) => c.includes('/contents/')).length };
}

async function setup(withToken = true) {
  const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES (?, 'RT', 'sr', '', '', 1, 100, '2026-11-01T00:00:00.000Z')").bind(KEYRING_PROJECT).run();
  if (withToken) await mergeKitSecrets(env, KEYRING_PROJECT, { GH_TOKEN: 'tok' }, 'test');
  return env;
}

describe('hub builds project knowledge from GitHub (RT-0485)', () => {
  it('stores CLAUDE.md, tree, ADRs, history and the sha, redacted, and skips projects without github', async () => {
    const env = await setup();
    const gh = fakeGithub();
    const result = await runGithubKnowledge(env, NOW, gh.fetcher);
    expect(result).toEqual({ ran: true, updated: 1 });
    const k = await readKnowledge(env, 'pad-order');
    expect(k.commit_sha).toBe(SHA);
    expect(k.snapshot).toContain('## Ghi chú dự án (CLAUDE.md)');
    expect(k.snapshot).toContain('Project rules.');
    expect(k.snapshot).toContain('src/');
    expect(k.snapshot).toContain('  app/ (1 files)');
    expect(k.snapshot).not.toContain('node_modules');
    expect(k.snapshot).toContain('- 0001 first decision');
    expect(k.snapshot).toContain('2026-11-20 fix: one');
    expect(k.snapshot).toContain('[redacted]');
    expect(k.snapshot).not.toContain('abc123secret');
    expect(k.snapshot).not.toContain('/Users/dev');
    expect((await readKnowledge(env, 'site-backup')).snapshot).toBe('');
    expect(gh.calls.every((c) => c.includes('acme-pad-order'))).toBe(true);
  });

  it('makes no content fetch and keeps the snapshot when the sha is unchanged', async () => {
    const env = await setup();
    await runGithubKnowledge(env, NOW, fakeGithub().fetcher);
    const before = await readKnowledge(env, 'pad-order');
    const gh = fakeGithub();
    await runGithubKnowledge(env, NOW + 2 * 3600_000, gh.fetcher);
    expect(gh.contentCalls()).toBe(0);
    expect(gh.calls.some((c) => c.includes('/git/trees/'))).toBe(false);
    const after = await readKnowledge(env, 'pad-order');
    expect(after.snapshot).toBe(before.snapshot);
    expect(after.commit_sha).toBe(SHA);
  });

  it('rotates through projects so repos that keep failing do not starve the rest', async () => {
    const env = await setup();
    for (let i = 0; i < 9; i += 1) {
      await env.DB.prepare("INSERT INTO projects (id, name, org, description, repo_path, github, active, sort, created_at) VALUES (?, ?, 'sr', '', '', 'example-org/gone', 1, 1, '2026-11-01T00:00:00.000Z')")
        .bind(`aa-broken-${i}`, `Broken ${i}`).run();
    }
    const failing = fakeGithub(); // every repo but LGC-PadOrder answers 500
    await runGithubKnowledge(env, NOW, failing.fetcher);
    expect((await readKnowledge(env, 'pad-order')).commit_sha).toBe('');
    await runGithubKnowledge(env, NOW + 3600_000, fakeGithub().fetcher);
    expect((await readKnowledge(env, 'pad-order')).commit_sha).toBe(SHA);
  });

  it('runs at most once per hour', async () => {
    const env = await setup();
    await runGithubKnowledge(env, NOW, fakeGithub().fetcher);
    const gh = fakeGithub('b'.repeat(40));
    expect(await runGithubKnowledge(env, NOW + 600_000, gh.fetcher)).toEqual({ ran: false, updated: 0 });
    expect(gh.calls).toHaveLength(0);
    expect((await runGithubKnowledge(env, NOW + 3600_000, gh.fetcher)).updated).toBe(1);
  });

  it('does nothing without a GH_TOKEN', async () => {
    const env = await setup(false);
    const gh = fakeGithub();
    expect(await runGithubKnowledge(env, NOW, gh.fetcher)).toEqual({ ran: false, updated: 0 });
    expect(gh.calls).toHaveLength(0);
  });
});
