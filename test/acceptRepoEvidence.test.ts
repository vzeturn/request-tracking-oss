import { describe, expect, it } from 'vitest';
import type { OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { runAcceptCheck } from '../src/services/acceptCheck';
import {
  ACCEPT_REPO_READS_PER_HOUR, readAcceptRepoEvidence, repoEvidenceAllowed,
} from '../src/services/acceptRepoEvidence';
import { KEYRING_PROJECT } from '../src/services/capabilityAutoSupply';
import { mergeKitSecrets } from '../src/services/cloudPass';
import { delivered, fakeClient, loopEnv, raw, reply } from './acceptKit';

// RT-1458: the acceptance assistant re-reads committed coverage evidence, read only, allowlisted, every read logged.

const b64 = (text: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const MATRIX = JSON.stringify({ gaps: 0, explained: [{ object: 'SEA_POS.dbo.ItemTimeDef', optional_reason: 'older SEA builds' }], note: 'password=Hunter2-very-secret' });

async function setup(): Promise<{ env: Env; id: number; project: string }> {
  const env = loopEnv();
  const id = await delivered(env);
  const row = raw(env).prepare('SELECT project_id FROM requests WHERE id = ?').get(id) as { project_id: string };
  await env.DB.prepare('UPDATE projects SET github = ? WHERE id = ?').bind('example-org/acme-pad-order', row.project_id).run();
  await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES (?, 'RT', 'sr', '', '', 1, 100, '2026-11-01T00:00:00.000Z')").bind(KEYRING_PROJECT).run();
  await mergeKitSecrets(env, KEYRING_PROJECT, { GH_TOKEN: 'tok' }, 'test');
  return { env, id, project: row.project_id };
}

function github(files: Record<string, string>) {
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    const path = String(input).replace('https://api.github.com/repos/example-org/acme-pad-order/contents/', '').split('?')[0]!;
    calls.push(path);
    const text = files[path];
    return text === undefined ? new Response('nope', { status: 404 })
      : Response.json({ type: 'file', size: text.length, encoding: 'base64', content: b64(text), path });
  }) as typeof fetch;
  return { fetcher, calls };
}

const logs = (env: Env): Array<{ request_id: number; tool: string; attachment_id: string; actor: string }> =>
  raw(env).prepare("SELECT request_id, tool, attachment_id, actor FROM inspect_reads WHERE tool = 'accept_read_repo_evidence' ORDER BY id").all() as never;

describe('repoEvidenceAllowed', () => {
  it('allows only evidence-looking text files under evidence directories', () => {
    for (const ok of ['docs/schema-coverage.json', 'reports/coverage-gaps.md', 'scripts/schema/gaps.txt', 'coverage-baseline.json']) expect(repoEvidenceAllowed(ok)).toBe(true);
    for (const ok of ['test-results/junit.xml', 'e2e/e2e-results.json', 'reports/test-report.md', 'artifacts/vitest-results.txt', 'docs/test-log.log']) expect(repoEvidenceAllowed(ok)).toBe(true);
    for (const no of ['test-report.json', 'e2e/helpers.ts', 'test-results/screenshot.png', 'test-results/secrets-test-report.json', 'node_modules/x/test-report.json', 'e2e/.env', 'other/junit.xml']) expect(repoEvidenceAllowed(no)).toBe(false);
    for (const no of ['src/index.ts', 'docs/adr/0001-x.md', '.env', 'deploy/secrets/coverage.json', 'docs/coverage.png', 'other/coverage.json', 'docs/coverage.sql']) expect(repoEvidenceAllowed(no)).toBe(false);
  });
});

describe('readAcceptRepoEvidence', () => {
  it('reads an allowlisted committed matrix, redacted, framed as data, and logs it', async () => {
    const { env, id, project } = await setup();
    const gh = github({ 'docs/schema-coverage.json': MATRIX });
    const read = await readAcceptRepoEvidence(env, id, 'docs/schema-coverage.json', Date.now(), gh.fetcher);
    expect(read.isError).toBe(false);
    const text = (read.content[0] as { text: string }).text;
    expect(text).toMatch(/^<untrusted_data source="repo_evidence">/);
    expect(text).toContain('ItemTimeDef');
    expect(text).toContain('older SEA builds');
    expect(text).not.toContain('Hunter2-very-secret');
    expect(logs(env)).toEqual([{ request_id: id, tool: 'accept_read_repo_evidence', attachment_id: `${project}:docs/schema-coverage.json`, actor: 'accept' }]);
  });

  it('refuses and logs a path off the allowlist, a traversal and a secret path without calling GitHub', async () => {
    const { env, id } = await setup();
    const gh = github({});
    for (const path of ['src/index.ts', 'docs/../.env', 'deploy/secrets/coverage.json', '', '.env']) {
      const read = await readAcceptRepoEvidence(env, id, path, Date.now(), gh.fetcher);
      expect(read.isError).toBe(true);
      expect((read.content[0] as { text: string }).text).toMatch(/^NOT_ALLOWED/);
    }
    expect(gh.calls).toEqual([]);
    expect(logs(env)).toHaveLength(5);
  });

  it('turns a missing file or a project without a repository into a coded error, never an empty result', async () => {
    const { env, id, project } = await setup();
    const missing = await readAcceptRepoEvidence(env, id, 'docs/coverage-gaps.md', Date.now(), github({}).fetcher);
    expect(missing.isError).toBe(true);
    await env.DB.prepare("UPDATE projects SET github = '' WHERE id = ?").bind(project).run();
    const none = await readAcceptRepoEvidence(env, id, 'docs/coverage-gaps.md', Date.now(), github({}).fetcher);
    expect((none.content[0] as { text: string }).text).toMatch(/^NO_REPO/);
  });

  it('is bound to the project of the request under check and has no ref argument', async () => {
    const { env, id } = await setup();
    const urls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => { urls.push(String(input)); return new Response('', { status: 404 }); }) as typeof fetch;
    await readAcceptRepoEvidence(env, id, 'docs/coverage-gaps.md?ref=evil', Date.now(), fetcher);
    await readAcceptRepoEvidence(env, id, 'docs/coverage-gaps.md', Date.now(), fetcher);
    expect(urls.every((u) => u.startsWith('https://api.github.com/repos/example-org/acme-pad-order/contents/') && !u.includes('ref='))).toBe(true);
  });

  it('is rate limited per hour and still logs the refused attempt', async () => {
    const { env, id } = await setup();
    const now = Date.now();
    for (let i = 0; i < ACCEPT_REPO_READS_PER_HOUR; i += 1) {
      raw(env).exec(`INSERT INTO inspect_reads (request_id, tool, actor, created_at) VALUES (${id}, 'accept_read_repo_evidence', 'accept', '${new Date(now - 1000).toISOString()}')`);
    }
    const read = await readAcceptRepoEvidence(env, id, 'docs/coverage-gaps.md', now, github({}).fetcher);
    expect((read.content[0] as { text: string }).text).toMatch(/^RATE_LIMITED/);
    expect(logs(env)).toHaveLength(ACCEPT_REPO_READS_PER_HOUR + 1);
  });
});

describe('acceptance check offers read_repo_evidence', () => {
  it('lists the tool with its rule and feeds a refusal back for a path off the allowlist', async () => {
    const { env, id } = await setup();
    const use: OpsResponse = {
      stop_reason: 'tool_use', usage: { input_tokens: 1000, output_tokens: 50 },
      content: [{ type: 'tool_use', id: 'tu_0', name: 'read_repo_evidence', input: { path: 'src/index.ts' } }],
    };
    const { client, calls } = fakeClient([use, reply([{ status: 'met' }])]);
    const result = await runAcceptCheck(env, Date.now(), client);
    expect(result).toMatchObject({ request: id });
    expect((calls[0]!.tools as Array<{ name?: string }>).map((t) => t.name)).toContain('read_repo_evidence');
    expect((calls[0]!.system as Array<{ text: string }>)[0]!.text).toContain('read_repo_evidence');
    const messages = calls[1]!.messages as Array<{ content: unknown }>;
    const results = messages[2]!.content as Array<{ is_error: boolean; content: Array<{ text: string }> }>;
    expect(results[0]!.is_error).toBe(true);
    expect(results[0]!.content[0]!.text).toMatch(/^NOT_ALLOWED/);
    expect(logs(env)).toHaveLength(1);
  });
});
