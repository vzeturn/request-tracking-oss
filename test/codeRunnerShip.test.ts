import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM module of the runner image, no type declarations
import { maskOutput, resetShips, shipEnv, shipRoute, shipping } from '../deploy/code-runner/ship.mjs';
// @ts-expect-error plain ESM module of the runner image, no type declarations
import { SWEEP } from '../deploy/code-runner/lib.mjs';

// RT-1621 (ADR 0168): the ship endpoint of the code runner. Secrets reach the child env only and never its output.

const SECRET = 'FlyV1 fm2_' + 'x'.repeat(40);

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

type Result = { exit: number | null; timed_out: boolean; ms: number; output: string };

/** The exec is fake (SWEEP must never run here: it kills every process of the user). hold: the gate waits for release(). */
function harness(result: Result, cfg: { others?: number; sweepExit?: number; hold?: boolean } = {}) {
  const job = { dir: '/work/j', src: '/work/j/src', home: '/work/j/home', busy: false };
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const calls: Array<{ cmd: string; args: string[]; opts: { env: Record<string, string>; timeoutMs: number } }> = [];
  const closed: string[] = [];
  const sent: Array<{ status: number; body: unknown }> = [];
  let finish: () => void = () => undefined;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const deps = {
    exec: async (cmd: string, args: string[], opts: { env: Record<string, string>; timeoutMs: number }) => {
      calls.push({ cmd, args, opts });
      if (args[1] === SWEEP) return { exit: cfg.sweepExit ?? 0, timed_out: false, ms: 1, output: '' };
      if (cfg.hold) await held;
      return result;
    },
    otherJobs: () => cfg.others ?? 0,
    jobOf: (id: string) => { if (id !== 'ship-job-1') throw new HttpError(404, 'NO_JOB', 'no'); return job; },
    closeJob: async (id: string) => { closed.push(id); finish(); return { closed: true }; },
    readJson: async (req: { body: unknown }) => req.body,
    send: (_res: unknown, status: number, body: unknown) => { sent.push({ status, body }); },
    log: () => undefined,
    HttpError,
  };
  const call = (method: string, path: string, body: unknown = {}) =>
    shipRoute({ method, body }, {}, new URL(path, 'http://runner'), deps) as Promise<boolean>;
  const gate = () => calls.find((c) => c.args[1] !== SWEEP);
  return { job, calls, closed, sent, done, call, gate, release };
}

afterEach(() => resetShips());

describe('ship env', () => {
  it('adds the secrets to the job env and refuses reserved or malformed names', () => {
    const env = shipEnv('/h', { HUB_SHIP_SHA: 'abc', GITHUB_TOKEN: 'dropped' }, { FLY_API_TOKEN: SECRET });
    expect(env.FLY_API_TOKEN).toBe(SECRET);
    expect(env.HUB_SHIP_SHA).toBe('abc');
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.HOME).toBe('/h');
    expect(() => shipEnv('/h', {}, { PATH: '/evil' })).toThrow(/not allowed/);
    expect(() => shipEnv('/h', {}, { NODE_OPTIONS: '--require x' })).toThrow(/not allowed/);
    for (const name of ['SOURCE_VERSION', 'HUB_SHIP_SHA', 'GIT_COMMIT', 'TMPDIR', 'MISE_DATA_DIR']) expect(() => shipEnv('/h', {}, { [name]: 'x' })).toThrow(/not allowed/);
    expect(() => shipEnv('/h', {}, { lower: 'x' })).toThrow(/not allowed/);
    expect(() => shipEnv('/h', {}, { FLY_API_TOKEN: '' })).toThrow(/chars/);
  });

  it('masks secret values, credential shapes and a partial first line of a cut tail', () => {
    const out = maskOutput(`…[10 chars cut]\n${SECRET.slice(20)} half\nusing ${SECRET}\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz\ndone`, [SECRET]);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(SECRET.slice(20));
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(out).toContain('done');
  });
});

describe('ship route', () => {
  it('starts the gate with the secrets in env, answers 202, then returns the masked result and wipes the job', async () => {
    const h = harness({ exit: 0, timed_out: false, ms: 1200, output: `deploy with ${SECRET}\nok` });
    expect(await h.call('POST', '/jobs/ship-job-1/ship', { cmd: 'pnpm run deploy', timeout_s: 99999, secrets: { FLY_API_TOKEN: SECRET }, env: { HUB_SHIP_SHA: 'abc1234' } })).toBe(true);
    expect(h.sent[0]).toEqual({ status: 202, body: { state: 'running' } });
    await h.done;
    expect(h.gate()?.args).toEqual(['-c', 'pnpm run deploy']);
    expect(h.gate()?.opts.env.FLY_API_TOKEN).toBe(SECRET);
    expect(h.gate()?.opts.timeoutMs).toBe(3600 * 1000);
    expect(h.closed).toEqual(['ship-job-1']);
    expect(h.job.busy).toBe(false);
    await h.call('GET', '/jobs/ship-job-1/ship');
    const result = h.sent[1].body as { state: string; exit: number; output: string };
    expect(result).toMatchObject({ state: 'done', exit: 0 });
    expect(result.output).not.toContain(SECRET);
    expect(result.output).toContain('ok');
  });

  it('refuses a bad secret name before running anything and leaves other paths to server.mjs', async () => {
    const h = harness({ exit: 0, timed_out: false, ms: 1, output: '' });
    await expect(h.call('POST', '/jobs/ship-job-1/ship', { cmd: 'x', secrets: { LD_PRELOAD: 'evil.so' } })).rejects.toMatchObject({ code: 'BAD_SECRETS' });
    expect(h.calls).toHaveLength(0);
    expect(h.job.busy).toBe(false);
    expect(await h.call('POST', '/jobs/ship-job-1/run', {})).toBe(false);
    await expect(h.call('GET', '/jobs/ship-job-2/ship')).rejects.toMatchObject({ code: 'NO_SHIP' });
  });
});

describe('ship runs alone (RT-1621 review)', () => {
  it('refuses while other jobs are open and refuses a job that is not a ship job', async () => {
    const h = harness({ exit: 0, timed_out: false, ms: 1, output: '' }, { others: 1 });
    await expect(h.call('POST', '/jobs/ship-job-1/ship', { cmd: 'x' })).rejects.toMatchObject({ status: 409, code: 'RUNNER_BUSY' });
    await expect(h.call('POST', '/jobs/job-abc123/ship', { cmd: 'x' })).rejects.toMatchObject({ status: 400, code: 'NOT_SHIP_JOB' });
    expect(h.calls).toHaveLength(0);
    expect(h.job.busy).toBe(false);
  });

  it('sweeps before and after the gate, gives it its own cache, tmp and HOME, and holds the runner while it runs', async () => {
    const h = harness({ exit: 0, timed_out: false, ms: 5, output: 'ok' }, { hold: true });
    await h.call('POST', '/jobs/ship-job-1/ship', { cmd: 'pnpm run deploy', secrets: { FLY_API_TOKEN: SECRET } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shipping()).toBe(true);
    expect(h.calls[0].args).toEqual(['-c', SWEEP, 'sweep', '/work/j/cache']);
    const env = h.gate()!.opts.env;
    expect(Object.values(env).some((v) => String(v).startsWith('/cache'))).toBe(false);
    expect(env).toMatchObject({ HOME: '/work/j/home', TMPDIR: '/work/j/cache/tmp', npm_config_store_dir: '/work/j/cache/pnpm-store', COREPACK_HOME: '/work/j/cache/corepack' });
    expect(h.calls.filter((c) => c.args[1] === SWEEP)).toHaveLength(1);
    h.release();
    await h.done;
    expect(h.calls.at(-1)?.args).toEqual(['-c', SWEEP, 'sweep']);
    expect(h.closed).toEqual(['ship-job-1']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shipping()).toBe(false);
  });

  it('runs no gate when the sweep before it fails', async () => {
    const h = harness({ exit: 0, timed_out: false, ms: 1, output: '' }, { sweepExit: 1 });
    await h.call('POST', '/jobs/ship-job-1/ship', { cmd: 'pnpm run deploy' });
    await h.done;
    expect(h.gate()).toBeUndefined();
    await h.call('GET', '/jobs/ship-job-1/ship');
    expect(h.sent.at(-1)?.body).toMatchObject({ state: 'done', exit: null });
    expect(String((h.sent.at(-1)?.body as { output: string }).output)).toMatch(/sweep before the gate failed/);
  });

  it('a ship env refuses secret names that would move its caches or tmp', () => {
    for (const name of ['TMPDIR', 'MISE_DATA_DIR', 'COREPACK_HOME', 'GOMODCACHE', 'NUGET_PACKAGES']) {
      expect(() => shipEnv('/h', {}, { [name]: 'x' })).toThrow(/not allowed/);
    }
    expect(shipEnv('/h', {}, { GOOGLE_DEPLOY_KEY: 'k' }, { cache: '/work/j/cache' }).GOOGLE_DEPLOY_KEY).toBe('k');
  });
});
