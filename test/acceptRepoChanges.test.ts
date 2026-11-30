import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { acceptRepoChangesTool, readAcceptRepoChanges, readAcceptRepoEvidence } from '../src/services/acceptRepoEvidence';
import { CHANGE_KINDS } from '../src/services/repoRead';
import { KEYRING_PROJECT } from '../src/services/capabilityAutoSupply';
import { mergeKitSecrets } from '../src/services/cloudPass';
import { SHARED_ALL } from '../src/services/sharedKits';
import { delivered, loopEnv, raw } from './acceptKit';

// RT-1498/1499: the acceptance assistant reads the repository history (merged PRs, commits), read only, logged.
// RT-1503: the hub's GitHub token is found in the shared kit layer, not only in the keyring kit itself.

async function setup(tokenScope: string = KEYRING_PROJECT): Promise<{ env: Env; id: number; project: string }> {
  const env = loopEnv();
  const id = await delivered(env);
  const row = raw(env).prepare('SELECT project_id FROM requests WHERE id = ?').get(id) as { project_id: string };
  await env.DB.prepare('UPDATE projects SET github = ? WHERE id = ?').bind('example-org/acme-pad-order', row.project_id).run();
  await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES (?, 'RT', 'sr', '', '', 1, 100, '2026-11-01T00:00:00.000Z')").bind(KEYRING_PROJECT).run();
  await mergeKitSecrets(env, tokenScope, { GH_TOKEN: 'tok-shared' }, 'test');
  return { env, id, project: row.project_id };
}

function github(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const auth: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).replace('https://api.github.com/repos/example-org/acme-pad-order', '');
    calls.push(path);
    auth.push(String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ''));
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    return key ? Response.json(routes[key]) : new Response('nope', { status: 404 });
  }) as typeof fetch;
  return { fetcher, calls, auth };
}

const logs = (env: Env): Array<{ tool: string; attachment_id: string; actor: string }> =>
  raw(env).prepare("SELECT tool, attachment_id, actor FROM inspect_reads WHERE tool = 'accept_read_repo_evidence' ORDER BY id").all() as never;

describe('readAcceptRepoChanges', () => {
  it('offers exactly the kinds repoChanges serves', () => {
    expect(acceptRepoChangesTool.input_schema.properties.kind.enum).toEqual([...CHANGE_KINDS]);
  });

  it('reads one PR of the request project, framed as data, and logs it', async () => {
    const { env, id, project } = await setup();
    const gh = github({
      '/pulls/536/files': [{ filename: 'src/Kds.cs' }],
      '/pulls/536': { number: 536, title: 'feat(kds): bump recall', merged_at: '2026-11-28T08:00:00Z', merged: true, state: 'closed', body: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123456789', user: { login: 'dev' } },
    });
    const read = await readAcceptRepoChanges(env, id, { kind: 'pull', number: 536 }, Date.now(), gh.fetcher);
    expect(read.isError).toBe(false);
    const text = (read.content[0] as { text: string }).text;
    expect(text).toMatch(/^<untrusted_data source="repo_changes">/);
    expect(text).toContain('"merged":true');
    expect(text).toContain('src/Kds.cs');
    expect(text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(logs(env)).toEqual([{ tool: 'accept_read_repo_evidence', attachment_id: `${project}:changes:pull#536`, actor: 'accept' }]);
  });

  it('refuses an unknown kind without calling GitHub, and still logs the attempt', async () => {
    const { env, id } = await setup();
    const gh = github({});
    const read = await readAcceptRepoChanges(env, id, { kind: 'workflow_runs' }, Date.now(), gh.fetcher);
    expect(read.isError).toBe(true);
    expect((read.content[0] as { text: string }).text).toMatch(/^INVALID/);
    expect(gh.calls).toEqual([]);
    expect(logs(env)).toHaveLength(1);
  });

  it('lists merged PRs only', async () => {
    const { env, id } = await setup();
    const gh = github({ '/pulls?': [{ number: 2, title: 'open', merged_at: null }, { number: 1, title: 'done', merged_at: '2026-11-27T00:00:00Z' }] });
    const read = await readAcceptRepoChanges(env, id, { kind: 'pulls' }, Date.now(), gh.fetcher);
    const text = (read.content[0] as { text: string }).text;
    expect(text).toContain('"number":1');
    expect(text).not.toContain('"number":2');
  });
});

describe('hub GitHub token from the shared kit layer', () => {
  it('reads with the _shared GH_TOKEN when the keyring kit has none', async () => {
    const { env, id } = await setup(SHARED_ALL);
    const gh = github({ '/commits': [{ sha: 'f8aea3fca9f71dc6408ae45c49b084e2ecfaa4a5', commit: { message: 'feat: x', author: { date: '2026-11-28T10:00:00Z' } } }] });
    const read = await readAcceptRepoChanges(env, id, { kind: 'commits' }, Date.now(), gh.fetcher);
    expect(read.isError).toBe(false);
    expect(gh.auth).toEqual(['Bearer tok-shared']);
    const file = await readAcceptRepoEvidence(env, id, 'docs/schema-coverage.json', Date.now(), github({}).fetcher);
    expect((file.content[0] as { text: string }).text).not.toMatch(/^NO_TOKEN/);
  });
});
