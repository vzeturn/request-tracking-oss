import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { toolsetFor } from '../src/ai/opsAgent';
import { INSPECT_TOOLS, callInspectTool, handleInspect } from '../src/mcp/inspect';
import { callRepoTool } from '../src/services/repoTools';
import { KEYRING_PROJECT } from '../src/services/capabilityAutoSupply';
import { mergeKitSecrets } from '../src/services/cloudPass';
import { testEnv } from './d1';

/** RT-0458: repo_file and repo_changes of the inspection console, with a hand-written GitHub. */

type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const body = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0]!.text);
const isError = (result: unknown) => (result as { isError?: boolean }).isError === true;
const b64 = (bytes: Uint8Array | string) => btoa(String.fromCharCode(...(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes)));

async function setup(withToken = true) {
  const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES (?, 'RT', 'sr', '', '', 1, 100, '2026-11-01T00:00:00.000Z')").bind(KEYRING_PROJECT).run();
  if (withToken) await mergeKitSecrets(env, KEYRING_PROJECT, { GH_TOKEN: 'tok' }, 'test');
  return env;
}

const BIG = 'x'.repeat(70_000);
const ROUTES: Record<string, () => Response> = {
  '/contents/CHANGELOG.md': () => Response.json({ type: 'file', size: 40, encoding: 'base64', content: b64('# Changelog\nkey password=hunter2abc\n'), path: 'CHANGELOG.md' }),
  '/contents/big.md': () => Response.json({ type: 'file', size: BIG.length, encoding: 'base64', content: b64(BIG), path: 'big.md' }),
  '/contents/logo.png': () => Response.json({ type: 'file', size: 4, encoding: 'base64', content: b64(new Uint8Array([137, 80, 0, 71])), path: 'logo.png' }),
  '/contents/docs': () => Response.json([{ name: 'adr', path: 'docs/adr', type: 'dir' }, { name: 'a.md', path: 'docs/a.md', type: 'file' }, { name: '.env', path: 'docs/.env', type: 'file' }]),
  '/contents/link.md': () => Response.json({ type: 'file', size: 5, encoding: 'base64', content: b64('SECRET'), path: '.env' }),
  '/contents/sub': () => Response.json({ type: 'submodule', size: 0, path: 'sub' }),
  '/contents/sym': () => Response.json({ type: 'symlink', size: 3, path: 'sym' }),
  '/contents/many': () => Response.json(Array.from({ length: 250 }, (_, i) => ({ name: `f${i}`, path: `many/f${i}`, type: 'file' }))),
  '/pulls?state=closed&sort=updated&direction=desc&per_page=6': () => Response.json([
    { number: 9, title: 'closed unmerged', merged_at: null, user: { login: 'a' }, html_url: 'u9' },
    { number: 8, title: 'feat: x', merged_at: '2026-11-20T01:00:00Z', user: { login: 'bob' }, html_url: 'https://github.com/o/r/pull/8' },
    { number: 7, title: 'fix: y', merged_at: '2026-11-19T01:00:00Z', user: { login: 'amy' }, html_url: 'u7' },
  ]),
  '/pulls/8': () => Response.json({ number: 8, title: 'feat: x', body: `why\ntoken=abcdef123456\n${'z'.repeat(5000)}`, merged: true, merged_at: '2026-11-20T01:00:00Z', state: 'closed', user: { login: 'bob' }, html_url: 'u8' }),
  '/pulls/8/files?per_page=100': () => Response.json([{ filename: 'src/a.ts' }, { filename: 'CHANGELOG.md' }]),
  '/commits?per_page=10&path=CHANGELOG.md': () => Response.json([{ sha: 'a'.repeat(40), commit: { message: 'docs: log\n\nbody', author: { date: '2026-11-20T02:00:00Z' } }, author: { login: 'bob' } }]),
  '/deployments?per_page=2': () => Response.json([{ id: 5, sha: 'b'.repeat(40), ref: 'master', environment: 'production', created_at: '2026-11-20T03:00:00Z' }]),
  '/deployments/5/statuses?per_page=1': () => Response.json([{ state: 'success' }]),
  '/releases?per_page=10': () => Response.json([{ tag_name: 'v1.2', name: 'One two', created_at: '2026-11-18T00:00:00Z', published_at: '2026-11-18T00:01:00Z', draft: false, prerelease: false, html_url: 'ru' }]),
};

function fake() {
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    const path = String(input).replace('https://api.github.com/repos/example-org/acme-pad-order', '');
    calls.push(path);
    const route = ROUTES[path];
    return route ? route() : new Response('nope', { status: 404 });
  }) as typeof fetch;
  return { fetcher, calls };
}

const call = (env: Env, name: string, args: Record<string, unknown>, gh = fake()) => callRepoTool(env, name, args, gh.fetcher) as Promise<unknown>;

describe('repo_file', () => {
  it('reads a text file, redacted, and logs the read', async () => {
    const env = await setup();
    const result = body(await call(env, 'repo_file', { project: 'pad-order', path: 'CHANGELOG.md' }));
    expect(result).toMatchObject({ kind: 'file', path: 'CHANGELOG.md', truncated: false });
    expect(result.content).toContain('# Changelog');
    expect(result.content).not.toContain('hunter2abc');
    expect(raw(env).prepare('SELECT request_id, tool, attachment_id FROM inspect_reads').all()).toEqual([{ request_id: 0, tool: 'repo_file', attachment_id: 'pad-order:CHANGELOG.md' }]);
  });

  it('lists a directory without secret-looking entries', async () => {
    const result = body(await call(await setup(), 'repo_file', { project: 'pad-order', path: 'docs/' }));
    expect(result).toEqual({ kind: 'directory', path: 'docs', entries: [{ name: 'adr', type: 'dir' }, { name: 'a.md', type: 'file' }], truncated: false });
  });

  it('refuses secret paths without calling GitHub', async () => {
    const env = await setup();
    const gh = fake();
    for (const path of ['.env', '.env.production', 'deploy/secrets/x.json', 'secrets/a', 'app/secrets/a', 'certs/site.pem', 'a/b.key', 'x.p12', 'x.pfx', 'ssh/id_rsa', 'id_rsa.pub', 'console/.dev.vars']) {
      const out = await call(env, 'repo_file', { project: 'pad-order', path }, gh);
      expect(isError(out), path).toBe(true);
      expect(body(out).code).toBe('REFUSED');
    }
    expect(gh.calls).toEqual([]);
  });

  it('refuses ".." and absolute paths and a bad ref', async () => {
    const env = await setup();
    const gh = fake();
    for (const args of [{ path: '../x' }, { path: 'a/../../x' }, { path: '/etc/passwd' }, { path: 'a\\b' }, { path: 'a', ref: '..' }, { path: 'a', ref: 'x y' }]) {
      const out = await call(env, 'repo_file', { project: 'pad-order', ...args }, gh);
      expect(isError(out)).toBe(true);
      expect(body(out).code).toBe('INVALID');
    }
    expect(gh.calls).toEqual([]);
  });

  it('truncates at 60 KB and says so', async () => {
    const result = body(await call(await setup(), 'repo_file', { project: 'pad-order', path: 'big.md' }));
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBe(60_000);
  });

  it('refuses binary content', async () => {
    const out = await call(await setup(), 'repo_file', { project: 'pad-order', path: 'logo.png' });
    expect(isError(out)).toBe(true);
    expect(body(out).code).toBe('BINARY');
  });

  it('sends the ref to GitHub', async () => {
    const gh = fake();
    await call(await setup(), 'repo_file', { project: 'pad-order', path: 'docs', ref: 'v1.2' }, gh);
    expect(gh.calls).toEqual(['/contents/docs?ref=v1.2']);
  });

  it('answers a GitHub 404 with a clear error', async () => {
    const out = await call(await setup(), 'repo_file', { project: 'pad-order', path: 'missing.md' });
    expect(isError(out)).toBe(true);
    expect(body(out).code).toBe('NOT_FOUND');
  });

  it('errors without a token, for an unknown project and for a project without a repository', async () => {
    const env = await setup(false);
    expect(body(await call(env, 'repo_file', { project: 'pad-order', path: 'a' })).code).toBe('NO_TOKEN');
    expect(body(await call(env, 'repo_file', { project: 'no-such', path: 'a' })).code).toBe('NOT_FOUND');
    expect(body(await call(env, 'repo_file', { project: KEYRING_PROJECT, path: 'a' })).code).toBe('NO_REPO');
  });

  it('reports a GitHub failure as an error, not an empty answer', async () => {
    const env = await setup();
    const down = (async () => new Response('x', { status: 502 })) as typeof fetch;
    const out = await callRepoTool(env, 'repo_changes', { project: 'pad-order', kind: 'pulls' }, down);
    expect(isError(out)).toBe(true);
    expect(body(out).code).toBe('GITHUB_ERROR');
    const thrown = (async () => { throw new Error('net'); }) as typeof fetch;
    expect(body(await callRepoTool(env, 'repo_file', { project: 'pad-order', path: 'a' }, thrown)).code).toBe('GITHUB_UNREACHABLE');
  });
});

describe('repo_file hardening', () => {
  it('refuses a body whose resolved path differs, a symlink and a submodule', async () => {
    const env = await setup();
    for (const path of ['link.md', 'sub', 'sym']) {
      const out = await call(env, 'repo_file', { project: 'pad-order', path });
      expect(isError(out), path).toBe(true);
    }
    expect(body(await call(env, 'repo_file', { project: 'pad-order', path: 'link.md' })).code).toBe('REFUSED');
  });

  it('caps a directory listing and flags it', async () => {
    const result = body(await call(await setup(), 'repo_file', { project: 'pad-order', path: 'many' }));
    expect(result.entries).toHaveLength(200);
    expect(result.truncated).toBe(true);
    expect(body(await call(await setup(), 'repo_file', { project: 'pad-order', path: 'docs' })).truncated).toBe(false);
  });
});

describe('redaction', () => {
  it('masks GitHub token kinds and whole PEM blocks', async () => {
    const { redact } = await import('../src/services/githubKnowledge');
    for (const t of ['github_pat_' + 'a'.repeat(30), 'gho_' + 'a'.repeat(25), 'ghs_' + 'a'.repeat(25), 'ghu_' + 'a'.repeat(25), 'ghr_' + 'a'.repeat(25)]) expect(redact(`x ${t} y`)).toBe('x [redacted] y');
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef\n-----END RSA PRIVATE KEY-----';
    expect(redact(`a\n${pem}\nb`)).toBe('a\n[redacted]\nb');
  });
});

describe('repo_changes', () => {
  it('lists merged PRs only', async () => {
    const result = body(await call(await setup(), 'repo_changes', { project: 'pad-order', kind: 'pulls', limit: 2 }));
    expect(result.pulls).toEqual([
      { number: 8, title: 'feat: x', merged_at: '2026-11-20T01:00:00Z', author: 'bob', url: 'https://github.com/o/r/pull/8' },
      { number: 7, title: 'fix: y', merged_at: '2026-11-19T01:00:00Z', author: 'amy', url: 'u7' },
    ]);
  });

  it('reads one PR: capped redacted body, files, merged state', async () => {
    const result = body(await call(await setup(), 'repo_changes', { project: 'pad-order', kind: 'pull', number: 8 }));
    expect(result).toMatchObject({ number: 8, merged: true, state: 'closed', files: ['src/a.ts', 'CHANGELOG.md'], files_truncated: false });
    expect(result.body.length).toBeLessThanOrEqual(4001);
    expect(result.body).not.toContain('abcdef123456');
    expect(body(await call(await setup(), 'repo_changes', { project: 'pad-order', kind: 'pull' })).code).toBe('INVALID');
  });

  it('lists commits of a path with the first message line', async () => {
    const result = body(await call(await setup(), 'repo_changes', { project: 'pad-order', kind: 'commits', path: 'CHANGELOG.md' }));
    expect(result.commits).toEqual([{ sha: 'a'.repeat(12), date: '2026-11-20T02:00:00Z', author: 'bob', message: 'docs: log' }]);
  });

  it('lists deployments with their latest state and releases', async () => {
    const env = await setup();
    const deployments = body(await call(env, 'repo_changes', { project: 'pad-order', kind: 'deployments', limit: 2 }));
    expect(deployments.deployments).toEqual([{ environment: 'production', created_at: '2026-11-20T03:00:00Z', sha: 'b'.repeat(12), ref: 'master', state: 'success' }]);
    const releases = body(await call(env, 'repo_changes', { project: 'pad-order', kind: 'releases' }));
    expect(releases.releases[0]).toMatchObject({ tag: 'v1.2', draft: false, prerelease: false });
  });

  it('rejects an unknown kind and a missing token', async () => {
    expect(body(await call(await setup(), 'repo_changes', { project: 'pad-order', kind: 'x' })).code).toBe('INVALID');
    expect(body(await call(await setup(false), 'repo_changes', { project: 'pad-order', kind: 'pulls' })).code).toBe('NO_TOKEN');
  });
});

describe('reachability', () => {
  it('is served by the inspection console and enabled in the ops and acceptance toolset when the policy lists it', async () => {
    expect(INSPECT_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['repo_file', 'repo_changes']));
    const env = await setup(false);
    const listed = await (await handleInspect(env, new Request('https://x/mcp/inspect', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }))).json() as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['repo_file', 'repo_changes']));
    const [toolset] = toolsetFor({ read_tools: ['repo_file', 'repo_changes'], write_tools: [], blocked_tools: [] }) as Array<{ configs: Record<string, unknown> }>;
    expect(Object.keys(toolset!.configs)).toEqual(['repo_file', 'repo_changes']);
    // Through callInspectTool, without a request id.
    expect(body(await callInspectTool(env, 'repo_file', { project: 'pad-order', path: 'a' })).code).toBe('NO_TOKEN');
  });
});
