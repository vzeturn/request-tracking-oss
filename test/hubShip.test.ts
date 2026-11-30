import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import type { AcceptVerdict } from '../src/ai/acceptCheck';
import type { CodeRunner } from '../src/services/codeRunner';
import { AppError } from '../src/env';
import { HUB_SHIP_ACTOR, SHIP_DEPLOYED_EVENT, SHIP_HANDOFF_EVENT, queueShip, runHubShip, shipOnMerged, type HubShipDeps } from '../src/services/hubShip';
import type { ShipStart, ShipStatus } from '../src/services/hubShipRunner';
import type { ShipVerifyRun } from '../src/services/hubShipVerify';
import { HUB_OWNER_ACTOR_NAMES } from '../src/services/needsInfoSweep';
import { createRequest } from '../src/services/requests';
import { loopEnv, raw } from './acceptKit';
import { FEATURE, OWNER, ctxOf } from './d1';

// RT-1621 (ADR 0168): after the hub merged its own code job, it ships the merge with the repo's gate on the code runner,
// checks the running version and every criterion, and delivers; anything else is a handoff without retry.

const SHA = 'c'.repeat(40);
const SECRET = 'cf-secret-value-1234567890';
const VERSION = 'https://pda.test/health/version';
const PROJECT = { deploy: 'npm ci && npm run deploy', version_url: VERSION, secrets: ['CLOUDFLARE_API_TOKEN'], pages: ['https://pda.test/'], timeout_s: 900 };
const T0 = Date.parse('2026-11-29T01:00:00.000Z');
const MIN = 60_000;

function shipEnv(project: Record<string, unknown> = PROJECT): Env {
  const env = loopEnv({ CODE_RUNNER_URL: 'https://runner.test', CODE_RUNNER_TOKEN: 't'.repeat(48) });
  raw(env).exec(`INSERT INTO settings (key, value, updated_at) VALUES ('hub_code_ship', 'on', 'x'), ('hub_ship_projects', '${JSON.stringify({ 'pad-order': project })}', 'x')`);
  return env;
}

/** An approved request with a done full code job that merged PR 7. */
async function merged(env: Env, patch: Partial<typeof FEATURE> = {}): Promise<number> {
  const created = await createRequest(ctxOf(env, OWNER), { ...FEATURE, type: 'change', ...patch });
  raw(env).exec(`INSERT INTO hub_code_jobs (request_id, round_key, repo, state, reason, branch, pr_url, files, created_at, finished_at)
    VALUES (${created.id}, 'r1', 'o/r', 'done', 'PR 7 merged', 'hub/x', 'https://github.com/o/r/pull/7', '["web/src/print.ts"]', '2026-11-29T00:50:00.000Z', '2026-11-29T00:59:00.000Z')`);
  return created.id;
}

const met = (criterion: string, evidence: string) => ({ criterion, status: 'met' as const, evidence, needed: '', provider: 'team' as const, clear: true });
const VERDICT: AcceptVerdict = {
  criteria: [
    met('Order 3 món in ra 1 phiếu tổng và 3 phiếu món', 'công cụ orders_get -> order #12 có 1 phiếu tổng và 3 phiếu món'),
    met('Có công tắc bật tắt theo máy in', 'GET https://pda.test/ -> trang cài đặt máy in có công tắc "In phiếu món"'),
  ],
  overall: 'pass', missing_tools: [], summary: 'đạt',
} as AcceptVerdict;

function fakes(opts: { exit?: number | null; output?: string; version?: string; head?: string; verdict?: AcceptVerdict | null; kit?: Record<string, string> | null } = {}) {
  const log: string[] = [];
  const starts: Array<{ job: string; input: ShipStart }> = [];
  let status: ShipStatus | null = { state: 'running' };
  const runner = {
    open: async (job: string) => { log.push(`open ${job}`); return { files: 3 }; },
    close: async (job: string) => { log.push(`close ${job}`); },
  } as unknown as CodeRunner;
  const deps: HubShipDeps = {
    client: {} as HubShipDeps['client'],
    runner,
    ship: {
      start: async (job, input) => { starts.push({ job, input }); },
      status: async () => status,
    },
    relay: { archive: async () => ({ sha: opts.head ?? SHA, branch: 'master', body: new ReadableStream<Uint8Array>() }) },
    kit: async () => (opts.kit === undefined ? { CLOUDFLARE_API_TOKEN: SECRET, OTHER_PROJECT_KEY: 'never-sent-value' } : opts.kit),
    fetcher: (async (url: string) => new Response(String(url) === VERSION ? (opts.version ?? JSON.stringify({ sha: SHA })) : '<h1>PDA</h1>')) as unknown as typeof fetch,
    verify: async (): Promise<ShipVerifyRun> => ({ verdict: opts.verdict === undefined ? VERDICT : opts.verdict, stop: 'end_turn', model: 'm', calls: 3, costUsd: 0.12, secrets: [] }),
  };
  const finish = () => {
    status = { state: 'done', exit: opts.exit === undefined ? 0 : opts.exit, timed_out: false, ms: 61_000,
      output: opts.output ?? `deploy with ${SECRET}\n      Tests  41 passed (41)\nhealthy` };
  };
  return { deps, log, starts, finish, lose: () => { status = null; } };
}

const ship = (env: Env, id: number) => raw(env).prepare('SELECT * FROM hub_ship_jobs WHERE request_id = ?').get(id) as Record<string, unknown>;
const req = (env: Env, id: number) => raw(env).prepare('SELECT * FROM requests WHERE id = ?').get(id) as Record<string, unknown>;
const comments = (env: Env, id: number) => (raw(env).prepare('SELECT body FROM comments WHERE request_id = ? AND internal = 1').all(id) as Array<{ body: string }>).map((c) => c.body).join('\n');
const events = (env: Env, id: number) => raw(env).prepare('SELECT kind, actor FROM events WHERE request_id = ? ORDER BY id').all(id) as Array<{ kind: string; actor: string }>;
const queue = (env: Env, id: number, extra: Partial<{ final: boolean; mergeSha: string; projectId: string }> = {}) =>
  queueShip(env, { requestId: id, projectId: 'pad-order', repo: 'o/r', prUrl: 'https://github.com/o/r/pull/7', mergeSha: SHA, final: true, ...extra }, T0);

describe('queueShip (slice 1 merge hook)', () => {
  it('queues only the final slice of an opted-in project, once per merge', async () => {
    const env = shipEnv();
    const id = await merged(env);
    expect(await queue(env, id, { final: false })).toBe('later');
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM hub_ship_jobs').get()).toEqual({ n: 0 });
    expect(await queue(env, id, { projectId: 'site-backup' })).toBeNull();
    expect(await queue(env, id)).toBe('queued');
    expect(await queue(env, id)).toBe('queued');
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM hub_ship_jobs').get()).toEqual({ n: 1 });
    expect(ship(env, id)).toMatchObject({ state: 'queued', merge_sha: SHA, pr_url: 'https://github.com/o/r/pull/7' });
  });

  it('records a skipped row with why for risky work and does nothing when shipping is off', async () => {
    const env = shipEnv();
    const risky = await merged(env, { title: 'Đổi cách tính tiền hoá đơn và thanh toán', description: 'Sửa số tiền thanh toán trên hoá đơn.' });
    expect(await queue(env, risky)).toBe('skipped');
    expect(String(ship(env, risky).reason)).toMatch(/rủi ro/);
    raw(env).exec("UPDATE settings SET value = 'off' WHERE key = 'hub_code_ship'");
    const other = await merged(env);
    expect(await queue(env, other)).toBeNull();
  });
});

describe('runHubShip', () => {
  it('deploys with the project secrets only, checks the version, verifies and delivers as the hub ship actor', async () => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    const f = fakes();
    expect(await runHubShip(env, T0, f.deps)).toEqual(['deploying']);
    expect(f.starts).toHaveLength(1);
    // The runner's checkout HEAD is a synthetic base commit, so the gate stamps its version from these (RT-1621 review).
    expect(f.starts[0]!.input).toMatchObject({ cmd: PROJECT.deploy, timeout_s: 900, env: { HUB_SHIP_SHA: SHA, GIT_COMMIT: SHA, SOURCE_VERSION: SHA }, secrets: { CLOUDFLARE_API_TOKEN: SECRET } });
    expect(Object.keys(f.starts[0]!.input.secrets)).toEqual(['CLOUDFLARE_API_TOKEN']);
    // Still running on the next tick: the state is kept, nothing restarts.
    expect(await runHubShip(env, T0 + 5 * MIN, f.deps)).toEqual(['deploying']);
    expect(f.starts).toHaveLength(1);
    f.finish();
    expect(await runHubShip(env, T0 + 20 * MIN, f.deps)).toEqual(['verifying']);
    expect(await runHubShip(env, T0 + 21 * MIN, f.deps)).toEqual(['delivered']);

    const row = req(env, id);
    expect(row.status).toBe('accepted');
    const lines = String(row.verification).split('\n');
    expect(lines[0]).toMatch(/^Triển khai: GET https:\/\/pda\.test\/health\/version -> commit c{9} đang chạy/);
    expect(lines[1]).toMatch(/^1\. Order 3 món .*: công cụ orders_get -> /);
    expect(lines[2]).toMatch(/^2\. Có công tắc .*: GET https:\/\/pda\.test\/ -> /);
    expect(JSON.parse(String(row.test_report))).toMatchObject({ command: PROJECT.deploy, passed: 41, failed: 0 });
    const kinds = events(env, id);
    expect(kinds.map((e) => e.kind)).toContain(SHIP_DEPLOYED_EVENT);
    expect(kinds.find((e) => e.kind === 'action:deliver')?.actor).toBe(HUB_SHIP_ACTOR.name);
    expect(ship(env, id)).toMatchObject({ state: 'delivered', deploy_exit: 0, calls: 3, cost_usd: 0.12 });
    expect(String(ship(env, id).version_seen)).toContain(SHA);
    expect(raw(env).prepare("SELECT hours, amount_vnd FROM work_logs WHERE request_id = ?").get(id)).toMatchObject({ amount_vnd: 0 });
    expect(row.claimed_by).toBe('');
  });

  it('never stores or posts a secret value', async () => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    const f = fakes({ exit: 2, output: `deploying with token ${SECRET} ...\nrolled back` });
    await runHubShip(env, T0, f.deps);
    f.finish();
    expect(await runHubShip(env, T0 + 10 * MIN, f.deps)).toEqual(['handed_off']);
    const dump = JSON.stringify([ship(env, id), comments(env, id), events(env, id), req(env, id)]);
    expect(dump).not.toContain(SECRET);
    expect(dump).not.toContain('never-sent-value');
  });

  it.each([[1, /từ chối/i], [2, /quay về bản cũ/], [3, /ngừng dịch vụ/]])('hands off on gate exit %i without retry', async (exit, text) => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    const f = fakes({ exit });
    await runHubShip(env, T0, f.deps);
    f.finish();
    expect(await runHubShip(env, T0 + 10 * MIN, f.deps)).toEqual(['handed_off']);
    expect(ship(env, id)).toMatchObject({ state: 'handed_off', deploy_exit: exit });
    expect(comments(env, id)).toMatch(text);
    expect(events(env, id).map((e) => e.kind)).toContain(SHIP_HANDOFF_EVENT);
    expect(req(env, id).status).toBe('approved');
    expect(f.log.some((l) => l.startsWith('close '))).toBe(true);
    expect(await runHubShip(env, T0 + 20 * MIN, f.deps)).toEqual([]);
    expect(f.starts).toHaveLength(1);
  });

  it('hands off when the running version is not the merge after the wait', async () => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    const f = fakes({ version: JSON.stringify({ sha: 'd'.repeat(40) }) });
    await runHubShip(env, T0, f.deps);
    f.finish();
    expect(await runHubShip(env, T0 + 10 * MIN, f.deps)).toEqual(['verifying']);
    expect(await runHubShip(env, T0 + 11 * MIN, f.deps)).toEqual(['verifying']);
    expect(await runHubShip(env, T0 + 30 * MIN, f.deps)).toEqual(['handed_off']);
    expect(comments(env, id)).toContain('không hiện commit ccccccccc');
    expect(req(env, id).status).toBe('approved');
  });

  it('hands off before deploying when the branch moved past the merge or the kit lacks a secret', async () => {
    const env = shipEnv();
    const moved = await merged(env);
    await queue(env, moved);
    expect(await runHubShip(env, T0, fakes({ head: 'e'.repeat(40) }).deps)).toEqual(['handed_off']);
    expect(comments(env, moved)).toMatch(/commit khác/);
    const noKey = await merged(env);
    await queue(env, noKey);
    const f = fakes({ kit: {} });
    expect(await runHubShip(env, T0, f.deps)).toEqual(['handed_off']);
    expect(comments(env, noKey)).toContain('thiếu CLOUDFLARE_API_TOKEN');
    expect(f.starts).toHaveLength(0);
  });

  it('hands off when a criterion is not met, and routes partner-only lines to partner_check', async () => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    const notMet = { ...VERDICT, criteria: [VERDICT.criteria[0]!, { ...VERDICT.criteria[1]!, status: 'not_met' as const, evidence: 'GET https://pda.test/ -> không thấy công tắc' }] };
    const f = fakes({ verdict: notMet as AcceptVerdict });
    await runHubShip(env, T0, f.deps); f.finish();
    await runHubShip(env, T0 + 10 * MIN, f.deps);
    expect(await runHubShip(env, T0 + 11 * MIN, f.deps)).toEqual(['handed_off']);
    expect(req(env, id).status).toBe('approved');

    const env2 = shipEnv();
    const id2 = await merged(env2);
    await queue(env2, id2);
    const device = { ...VERDICT, criteria: [VERDICT.criteria[0]!, { criterion: 'Có công tắc bật tắt theo máy in', status: 'external' as const, evidence: '', needed: 'Bật công tắc trên máy in thật ở bếp và in thử.', provider: 'partner' as const, clear: true }] };
    const g = fakes({ verdict: device as AcceptVerdict });
    await runHubShip(env2, T0, g.deps); g.finish();
    await runHubShip(env2, T0 + 10 * MIN, g.deps);
    expect(await runHubShip(env2, T0 + 11 * MIN, g.deps)).toEqual(['delivered']);
    const row = req(env2, id2);
    expect(row.status).toBe('delivered');
    expect(String(row.partner_check)).toMatch(/^2\. Có công tắc .*máy in thật/);
  });

  it('passes the open checks of the code jobs on as partner_check (RT-1621, ADR 0173)', async () => {
    const env = shipEnv();
    const id = await merged(env);
    raw(env).exec(`UPDATE hub_code_jobs SET checks = '["In thử hoá đơn trên máy in bếp thật"]', round_key = COALESCE((SELECT decided_at FROM requests WHERE id = ${id}), '') WHERE request_id = ${id}`);
    await queue(env, id);
    const f = fakes();
    await runHubShip(env, T0, f.deps); f.finish();
    await runHubShip(env, T0 + 10 * MIN, f.deps);
    await runHubShip(env, T0 + 11 * MIN, f.deps);
    expect(String(req(env, id).partner_check)).toContain('cần người có cửa hàng hoặc thiết bị thật xác nhận:\n- In thử hoá đơn trên máy in bếp thật');
  });

  it('a criterion that only asks the version URL for the merge SHA is met without an AI call (RT-1621)', async () => {
    const env = shipEnv();
    const id = await merged(env, { acceptance_criteria: `GET /health/version returns commit ${SHA}` });
    await queue(env, id);
    const f = fakes();
    let verifyCalls = 0;
    f.deps.verify = async () => { verifyCalls += 1; throw new Error('no AI call expected'); };
    f.deps.client = null;
    await runHubShip(env, T0, f.deps); f.finish();
    await runHubShip(env, T0 + 10 * MIN, f.deps);
    expect(await runHubShip(env, T0 + 11 * MIN, f.deps)).toEqual(['delivered']);
    expect(verifyCalls).toBe(0);
    const lines = String(req(env, id).verification).split('\n');
    expect(lines[1]).toBe(`1. GET /health/version returns commit ${SHA}: GET ${VERSION} -> commit ${SHA} đang chạy (hub so khớp với merge commit, không cần lượt AI)`);
    expect(ship(env, id)).toMatchObject({ state: 'delivered', calls: 0 });
  });

  it('the merge SHA survives the masking of the verify lines; other 40-hex values and run secrets do not (RT-1621)', async () => {
    const env = shipEnv();
    const id = await merged(env, { acceptance_criteria: `Order 3 món in ra 1 phiếu tổng và 3 phiếu món.\nGET ${VERSION} trả về commit ${SHA}` });
    await queue(env, id);
    const other = 'e'.repeat(40);
    const runToken = 'run-token-0123456789abcdef';
    const unchecked = { criterion: `GET ${VERSION} trả về commit ${SHA}`, status: 'external' as const, evidence: '', needed: 'hub không so được commit', provider: 'team' as const, clear: true };
    const verdict = { ...VERDICT, criteria: [met('Order 3 món in ra 1 phiếu tổng và 3 phiếu món', `công cụ orders_get -> build ${other} token ${runToken}, commit ${SHA}`), unchecked] };
    const f = fakes({ verdict: verdict as AcceptVerdict });
    f.deps.verify = async (): Promise<ShipVerifyRun> => ({ verdict: verdict as AcceptVerdict, stop: 'end_turn', model: 'm', calls: 2, costUsd: 0.1, secrets: [runToken] });
    await runHubShip(env, T0, f.deps); f.finish();
    await runHubShip(env, T0 + 10 * MIN, f.deps);
    expect(await runHubShip(env, T0 + 11 * MIN, f.deps)).toEqual(['delivered']);
    const verification = String(req(env, id).verification);
    const lines = verification.split('\n');
    expect(lines[1]).toContain(`commit ${SHA}`);
    expect(lines[2]).toMatch(new RegExp(`^2\\. GET .*: GET ${VERSION} -> commit ${SHA} đang chạy`));
    expect(verification).not.toContain(other);
    expect(verification).not.toContain(runToken);
  });

  it('the hub ship actor is an owner-kind hub actor the sweeps know', () => {
    expect(HUB_SHIP_ACTOR.kind).toBe('owner');
    expect(HUB_OWNER_ACTOR_NAMES).toContain(HUB_SHIP_ACTOR.name);
  });
});

describe('queueShip failure (RT-1621 review)', () => {
  it('shipOnMerged logs hub_ship_queue_failed and answers failed, never throws', async () => {
    const env = shipEnv();
    const id = await merged(env);
    raw(env).exec('DROP TABLE hub_ship_jobs');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await shipOnMerged(env, { requestId: id, projectId: 'pad-order', repo: 'o/r', prUrl: '', mergeSha: SHA, final: true })).toBe('failed');
      expect(spy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/"event":"hub_ship_queue_failed"/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('runHubShip races and waits (RT-1621 review)', () => {
  const counted = (f: ReturnType<typeof fakes>) => {
    let verifies = 0;
    const verify = f.deps.verify!;
    f.deps.verify = async (...args) => { verifies += 1; return verify(...args); };
    return () => verifies;
  };

  it('two overlapping ticks deploy once and verify once', async () => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    const f = fakes();
    const verifies = counted(f);
    expect((await Promise.all([runHubShip(env, T0, f.deps), runHubShip(env, T0, f.deps)])).flat()).toEqual(['deploying']);
    expect(f.starts).toHaveLength(1);
    expect(f.log.filter((l) => l.startsWith('open '))).toHaveLength(1);
    f.finish();
    expect((await Promise.all([runHubShip(env, T0 + 10 * MIN, f.deps), runHubShip(env, T0 + 10 * MIN, f.deps)])).flat()).toEqual(['verifying']);
    expect((await Promise.all([runHubShip(env, T0 + 11 * MIN, f.deps), runHubShip(env, T0 + 11 * MIN, f.deps)])).flat()).toEqual(['delivered']);
    expect(verifies()).toBe(1);
    expect(events(env, id).filter((e) => e.kind === 'action:deliver')).toHaveLength(1);
    expect(ship(env, id).lease_until).toBeNull();
  });

  it('a live lease of another tick is left alone; a lapsed one is taken', async () => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    const f = fakes();
    raw(env).prepare('UPDATE hub_ship_jobs SET lease_until = ? WHERE request_id = ?').run(new Date(T0 + 5 * MIN).toISOString(), id);
    expect(await runHubShip(env, T0, f.deps)).toEqual([]);
    expect(f.starts).toHaveLength(0);
    expect(await runHubShip(env, T0 + 6 * MIN, f.deps)).toEqual(['deploying']);
    expect(f.starts).toHaveLength(1);
  });

  it('a queued row whose tick died after starting the gate is polled, never started twice', async () => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    raw(env).prepare("UPDATE hub_ship_jobs SET runner_job = 'ship-1-old' WHERE request_id = ?").run(id);
    const f = fakes();
    expect(await runHubShip(env, T0, f.deps)).toEqual(['deploying']);
    expect(f.starts).toHaveLength(0);
    expect(ship(env, id)).toMatchObject({ state: 'deploying', runner_job: 'ship-1-old' });
    // No ship for the old job on the runner: it is closed and the gate starts fresh.
    const env2 = shipEnv();
    const id2 = await merged(env2);
    await queue(env2, id2);
    raw(env2).prepare("UPDATE hub_ship_jobs SET runner_job = 'ship-1-old' WHERE request_id = ?").run(id2);
    const g = fakes();
    g.lose();
    expect(await runHubShip(env2, T0, g.deps)).toEqual(['deploying']);
    expect(g.log).toContain('close ship-1-old');
    expect(g.starts).toHaveLength(1);
  });

  it('passes over a request a session holds and ships the next one; skips the held one after two hours', async () => {
    const env = shipEnv();
    const held = await merged(env);
    const free = await merged(env);
    await queue(env, held);
    await queue(env, free);
    raw(env).prepare("UPDATE requests SET claimed_by = 'cloud-session', claim_until = ? WHERE id = ?").run(new Date(T0 + 5 * 3_600_000).toISOString(), held);
    const f = fakes();
    expect(await runHubShip(env, T0, f.deps)).toEqual(['deploying']);
    expect(ship(env, free).state).toBe('deploying');
    expect(ship(env, held).state).toBe('queued');
    f.finish();
    // The gate of the other row is done; the held one is still passed over while it waits less than two hours.
    raw(env).prepare("UPDATE hub_ship_jobs SET state = 'delivered' WHERE request_id = ?").run(free);
    expect(await runHubShip(env, T0 + 30 * MIN, f.deps)).toEqual([]);
    expect(await runHubShip(env, T0 + 3 * 3_600_000, f.deps)).toEqual(['skipped']);
    expect(ship(env, held)).toMatchObject({ state: 'skipped', reason: 'phiên khác đang giữ yêu cầu' });
  });

  it('starts no gate while another ship of the runner is in flight (one gate at a time)', async () => {
    const env = shipEnv();
    const a = await merged(env);
    const b = await merged(env);
    await queue(env, a);
    await queue(env, b);
    const f = fakes();
    expect(await runHubShip(env, T0, f.deps)).toEqual(['deploying']);
    expect(await runHubShip(env, T0 + 5 * MIN, f.deps)).toEqual(['deploying']);
    expect(f.starts).toHaveLength(1);
    expect(ship(env, b).state).toBe('queued');
  });

  it('near the tick wall starts no gate and no verify pass', async () => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    const f = fakes();
    const verifies = counted(f);
    let clock = T0;
    f.deps.clock = () => clock;
    f.deps.deadline = T0 + 2 * MIN;
    expect(await runHubShip(env, T0, f.deps)).toEqual(['queued']);
    expect(f.starts).toHaveLength(0);
    f.deps.deadline = T0 + 10 * MIN;
    expect(await runHubShip(env, T0, f.deps)).toEqual(['deploying']);
    f.finish();
    clock = T0 + 5 * MIN;
    expect(await runHubShip(env, clock, f.deps)).toEqual(['verifying']);
    clock = T0 + 8 * MIN;
    expect(await runHubShip(env, clock, f.deps)).toEqual(['verifying']);
    expect(verifies()).toBe(0);
    expect(events(env, id).map((e) => e.kind)).toContain(SHIP_DEPLOYED_EVENT);
    f.deps.deadline = clock + 14 * MIN;
    expect(await runHubShip(env, clock, f.deps)).toEqual(['delivered']);
    expect(verifies()).toBe(1);
  });

  it('a busy runner is "try next tick": no handoff, the claim goes, the opened job is closed', async () => {
    const env = shipEnv();
    const id = await merged(env);
    await queue(env, id);
    const f = fakes();
    let busy = 1;
    f.deps.runner!.capacity = async () => ({ max: 4, busy });
    expect(await runHubShip(env, T0, f.deps)).toEqual(['queued']);
    expect(f.log).toEqual([]);
    expect(req(env, id).claimed_by).toBe('');
    busy = 0;
    const start = f.deps.ship!.start;
    f.deps.ship!.start = async () => { throw new AppError(409, 'CODE_RUNNER', 'runner ship start: 409 RUNNER_BUSY'); };
    expect(await runHubShip(env, T0 + 5 * MIN, f.deps)).toEqual(['queued']);
    expect(f.log.filter((l) => l.startsWith('close '))).toHaveLength(1);
    expect(ship(env, id)).toMatchObject({ state: 'queued', runner_job: '' });
    expect(comments(env, id)).toBe('');
    f.deps.runner!.open = async () => { throw new AppError(429, 'CODE_RUNNER', 'runner open: 429 SHIPPING'); };
    expect(await runHubShip(env, T0 + 10 * MIN, f.deps)).toEqual(['queued']);
    f.deps.runner!.open = async (job: string) => { f.log.push(`open ${job}`); return { files: 3 }; };
    f.deps.ship!.start = start;
    expect(await runHubShip(env, T0 + 15 * MIN, f.deps)).toEqual(['deploying']);
    expect(f.starts).toHaveLength(1);
  });
});
