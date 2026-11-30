import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { runHubCode } from '../src/services/hubCode';
import { archiveReason, openArchive, parseRepos, workspaceNote } from '../src/services/hubCodeRepos';
import { parseLoop } from '../src/services/hubCodeLoops';
import { TRANSIENT_FAIL_SQL } from '../src/services/hubCodeRetry';
import { fakeClient, raw } from './acceptKit';
import { FULL, SHA, docsRequest, fakeRelay, fakeRunner, job, notes, runnerEnv, step, tuningOf } from './hubCodeKit';

// RT-1626: a hub job of a pad-order request works in a workspace of the PadOrder web repo and the acme-pms backend,
// opens one PR per changed repo, and retries an archive whose transfer dropped.

const archive = (sha = SHA) => ({ sha, branch: 'master', body: new ReadableStream<Uint8Array>() });
const noWait = { sleep: async () => {} };
const BACKEND = 'B'.repeat(40).toLowerCase();

describe('archive open retry (RT-1626)', () => {
  it('fetches the archive again and reopens after a lost connection', async () => {
    let fetches = 0;
    let resets = 0;
    let opens = 0;
    const got = await openArchive('o/r', async () => { fetches += 1; return archive(); }, async () => {
      opens += 1;
      if (opens === 1) throw new Error('Error: Network connection lost.');
      return { files: 1 };
    }, { ...noWait, reset: async () => { resets += 1; } });
    expect(got.sha).toBe(SHA);
    expect({ fetches, opens, resets }).toEqual({ fetches: 2, opens: 2, resets: 1 });
  });

  it('states the cause when a 524 stays, and the reason still counts as transient for a later tick', async () => {
    let opens = 0;
    const error = await openArchive('example-org/acme-pms', async () => archive(), async () => {
      opens += 1;
      throw new Error('runner POST /jobs/x: 524 RUNNER timeout');
    }, noWait).catch((e: unknown) => e as Error);
    expect(opens).toBe(3);
    expect(error.message).toContain('mở archive example-org/acme-pms không được sau 3 lần');
    expect(error.message).toContain('Cloudflare 524');
    expect(error.message).toContain(': 524 RUNNER');
    // The job row's reason must still match the transient list (hubCodeRetry.TRANSIENT_FAIL_SQL), lower-cased by SQL.
    expect(TRANSIENT_FAIL_SQL).toContain("'%: 524%'");
    expect(archiveReason('o/r', new Error('Network connection lost'), 3)).toContain('kết nối bị ngắt');
  });

  it('gives a busy runner and a plain refusal back at once, and takes a lost answer of a landed mount', async () => {
    let opens = 0;
    const busy = await openArchive('o/r', async () => archive(), async () => { opens += 1; throw new Error('runner POST /jobs: 429 BUSY Runner busy.'); }, noWait).catch((e: unknown) => String(e));
    expect(busy).toContain('429 BUSY');
    const bad = await openArchive('o/r', async () => archive(), async () => { opens += 1; throw new Error('runner POST /jobs: 400 bad archive'); }, noWait).catch((e: unknown) => String(e));
    expect(bad).toContain('400 bad archive');
    expect(opens).toBe(2);
    let tries = 0;
    const landed = await openArchive('o/api', async () => archive(tries === 0 ? 'f'.repeat(40) : SHA), async () => {
      tries += 1;
      throw new Error(tries === 1 ? 'Network connection lost' : 'runner POST /jobs: 409 EXISTS Mount api exists.');
    }, noWait);
    expect(landed.sha).toBe('f'.repeat(40));
  });
});

it('keeps the mounted repos of a loop saved between cron ticks, dropping malformed entries', () => {
  const repos = [{ repo: 'example-org/acme-pms', dir: 'acme-pms', sha: SHA, readOnly: false }];
  const loop = parseLoop(JSON.stringify({ step: 3, turns: [], repos: [...repos, { repo: 'x' }, 7] }), 1);
  expect(loop.repos).toEqual(repos);
  expect(parseLoop(JSON.stringify({ step: 0, turns: [] }), 1).repos).toBeUndefined();
  expect(parseRepos('nope')).toEqual([]);
});

describe('multi-repo workspace (RT-1626)', () => {
  const WEB = { 'src/app.ts': 'export const total = (a: number) => a;\n', 'test/app.test.ts': 'x\n' };
  const API = { 'src/Orders.cs': 'return a;\n', 'Api.sln': 'x\n' };
  const extras = (env: Env, value: Record<string, unknown>) =>
    raw(env).prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('git_relay_extra_repos', JSON.stringify(value), '2026-11-30T00:00:00Z');
  const READ_API = step({ action: 'read', paths: ['hub-repos/acme-pms/src/Orders.cs'] });
  const EDIT_API = step({ action: 'edit', edits: [{ path: 'hub-repos/acme-pms/src/Orders.cs', old: 'a;', new: 'a + 1;' }] });
  const TEST_API = step({ action: 'run', cmd: 'dotnet test hub-repos/acme-pms/Api.sln' });
  const FINISH = step({ action: 'finish', summary: 'fix order total' });

  it('mounts the backend, edits it and opens its PR with repo-relative paths, never merging', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    extras(env, { 'example-org/acme-pms': { project: 'pad-order', dir: 'acme-pms' } });
    const runner = fakeRunner(WEB, [0], { 'acme-pms': API });
    const relay = fakeRelay({ 'example-org/acme-pms': BACKEND });
    const { client, calls } = fakeClient([READ_API, EDIT_API, TEST_API, FINISH]);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client, runner: runner.runner, relay: relay.relay })).toEqual(['done']);
    expect(runner.log.some((l) => l.endsWith(' acme-pms') && l.startsWith('mount '))).toBe(true);
    expect(JSON.stringify(calls[0]!.messages)).toContain('hub-repos/acme-pms/ là repo example-org/acme-pms');
    expect(relay.pushes).toHaveLength(1);
    expect(relay.pushes[0]).toMatchObject({ repo: 'example-org/acme-pms', base_sha: BACKEND, files: [{ path: 'src/Orders.cs' }] });
    expect(relay.prs.map((p) => p.repo)).toEqual(['example-org/acme-pms']);
    expect(relay.merges).toEqual([]);
    expect(job(env, id)).toMatchObject({ state: 'done', reason: 'PRs example-org/acme-pms#7 open (multi-repo, not merged)' });
    expect(JSON.parse(job(env, id).files)).toEqual(['hub-repos/acme-pms/src/Orders.cs']);
    expect(notes(env, id).join('\n')).toContain('merge backend trước');
  });

  it('opens one PR per repo when web and backend both change', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    extras(env, { 'example-org/acme-pms': 'pad-order' });
    const runner = fakeRunner(WEB, [0], { 'acme-pms': API });
    const relay = fakeRelay({ 'example-org/acme-pms': BACKEND });
    const READ_WEB = step({ action: 'read', paths: ['src/app.ts'] });
    const EDIT_WEB = step({ action: 'edit', edits: [{ path: 'src/app.ts', old: 'a;', new: 'a + 1;' }] });
    const { client } = fakeClient([READ_WEB, READ_API, EDIT_WEB, EDIT_API, TEST_API, FINISH]);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client, runner: runner.runner, relay: relay.relay })).toEqual(['done']);
    expect(relay.pushes.map((p) => [p.repo, p.base_sha, p.files.map((f) => f.path)])).toEqual([
      ['o/r', SHA, ['src/app.ts']],
      ['example-org/acme-pms', BACKEND, ['src/Orders.cs']],
    ]);
    expect(relay.prs.map((p) => p.repo)).toEqual(['o/r', 'example-org/acme-pms']);
    expect(relay.prs[0]!.body).toContain('o/r, example-org/acme-pms');
    expect(relay.merges).toEqual([]);
    expect(job(env, id)!.reason).toBe('PRs o/r#7, example-org/acme-pms#7 open (multi-repo, not merged)');
  });

  it('refuses edits in a read-only secondary repo', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    extras(env, { 'example-org/acme-pms': { project: 'pad-order', dir: 'acme-pms', read_only: true } });
    const runner = fakeRunner(WEB, [0], { 'acme-pms': API });
    const relay = fakeRelay();
    const { client, calls } = fakeClient([READ_API, EDIT_API, step({ action: 'handoff', reason: 'chỉ đọc' })]);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client, runner: runner.runner, relay: relay.relay })).toEqual(['handed_off']);
    expect(JSON.stringify(calls[2]!.messages)).toContain('repo phụ này chỉ đọc');
    expect(runner.state.get('hub-repos/acme-pms/src/Orders.cs')).toBe('return a;\n');
    expect(relay.pushes).toEqual([]);
    expect(job(env, id)!.state).toBe('handed_off');
  });

  it('works on the main repo when a secondary repo cannot be opened, and tells the model', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    extras(env, { 'example-org/acme-pms': 'pad-order' });
    const runner = fakeRunner(WEB);
    const { client, calls } = fakeClient([FINISH]);
    const relay = fakeRelay();
    const real = relay.relay.archive.bind(relay.relay);
    relay.relay.archive = async (e, r) => { if (r === 'example-org/acme-pms') throw new Error('Network connection lost.'); return real(e, r); };
    await runHubCode(env, Date.now(), tuningOf(FULL), { client, runner: runner.runner, relay: relay.relay });
    expect(job(env, id)!.reason).not.toContain('mở archive');
    expect(JSON.stringify(calls[0]?.messages ?? [])).toContain('Repo phụ example-org/acme-pms không mở được');
  });

  it('says a runner without mounts must be updated, and keeps the one-repo job unchanged without the setting', async () => {
    expect(workspaceNote([])).toBe('');
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    extras(env, { 'example-org/acme-pms': 'pad-order' });
    const old = fakeRunner(WEB);
    delete (old.runner as { mount?: unknown }).mount;
    const { client } = fakeClient([FINISH]);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client, runner: old.runner, relay: fakeRelay().relay })).toEqual(['failed']);
    expect(job(env, id)!.reason).toContain('rt-code-runner 1.4.0');
    expect(old.log.some((l) => l.startsWith('close '))).toBe(true);
  });
});
