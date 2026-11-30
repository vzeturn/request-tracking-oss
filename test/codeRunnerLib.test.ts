import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM module of the runner image, no type declarations
import { JOB_ID, LIMITS, MOUNT_ROOT, SWEEP, mainPathspec, mountName, mountedPaths, applyEdit, archiveLimit, authorized, isShipJob, jobEnv, maxJobs, openRefusal, parseStatus, reapable, redact, safeRel, shouldIdleExit, tail } from '../deploy/code-runner/lib.mjs';

// RT-1523 (ADR 0163): the hub code runner on Fly. Its guards are pure so they are tested here, not only on the machine.

const TOKEN = 'r'.repeat(48);

describe('code runner guards', () => {
  it('lets in only the exact bearer, and nobody when the token is unset or short', () => {
    expect(authorized(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(authorized(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(authorized(TOKEN, TOKEN)).toBe(false);
    expect(authorized(undefined, TOKEN)).toBe(false);
    expect(authorized('Bearer ', '')).toBe(false);
    expect(authorized('Bearer short', 'short')).toBe(false);
  });

  it('keeps paths inside the checkout and out of .git', () => {
    expect(safeRel('docs/README.md')).toBe('docs/README.md');
    for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', 'a//b', './a', '.git/config', 'a/.git/hooks/x', 'a\\b', 'a\0b']) {
      expect(safeRel(bad), bad).toBeNull();
    }
    expect(safeRel(42)).toBeNull();
  });

  it('applies one exact search/replace and refuses a missing, repeated or blind edit', () => {
    expect(applyEdit('a teh b', { old: 'teh', new: 'the' })).toEqual({ ok: true, text: 'a the b' });
    expect(applyEdit('a b', { old: 'x', new: 'y' })).toMatchObject({ ok: false, error: 'old text not found' });
    expect(applyEdit('x x', { old: 'x', new: 'y' }).error).toContain('more than once');
    expect(applyEdit('x', { old: '', new: 'y' }).ok).toBe(false);
    expect(applyEdit(null, { old: '', new: 'new file' })).toEqual({ ok: true, text: 'new file' });
    expect(applyEdit(null, { old: 'x', new: 'y' }).ok).toBe(false);
    expect(applyEdit('x', { old: 'x' }).ok).toBe(false);
  });

  it('cuts credentials out of command output', () => {
    const text = [
      'remote: https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r.git',
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345',
      'key sk-ant-api03-abcdefghijklmnop and github_pat_11ABCDEFGHIJKLMNOPQRSTUV',
      'https://codeload.github.com/o/r/legacy.tar.gz/sha?token=AABBCCDDEEFF0011',
    ].join('\n');
    const out = redact(text);
    expect(out).not.toMatch(/ghs_|abcdefghijklmnopqrstuvwxyz012345|sk-ant-api03|github_pat_|AABBCCDDEEFF0011/);
    expect(out).toContain('https://[redacted]@github.com/o/r.git');
    expect(out).toContain('?token=[redacted]');
  });

  it('keeps the end of long output, parses git status and builds a job env with no secrets', () => {
    expect(tail('abcdef', 10)).toBe('abcdef');
    expect(tail('abcdef', 2)).toMatch(/cut\]\nef$/);
    expect(parseStatus(' M docs/a.md\0?? docs/new file.md\0 D old.md\0')).toEqual([
      { path: 'docs/a.md', deleted: false }, { path: 'docs/new file.md', deleted: false }, { path: 'old.md', deleted: true },
    ]);
    const env = jobEnv('/work/j/home', { NODE_OPTIONS: '--max-old-space-size=512', GH_TOKEN: 'x', RUNNER_TOKEN: 'y', lower: 'z' });
    expect(env).toMatchObject({ HOME: '/work/j/home', CI: '1', NODE_OPTIONS: '--max-old-space-size=512' });
    expect(Object.keys(env).some((k) => /TOKEN|lower/.test(k))).toBe(false);
    expect(JOB_ID.test('rt-1523-ab12cd')).toBe(true);
    expect(JOB_ID.test('../x')).toBe(false);
  });

  it('takes 4 jobs at once by default, MAX_JOBS 1-8 when set (RT-1621)', () => {
    expect(LIMITS.jobs).toBe(4);
    expect(maxJobs(undefined)).toBe(4);
    expect(maxJobs('2')).toBe(2);
    expect(maxJobs('12')).toBe(8);
    expect(maxJobs('0')).toBe(4);
    expect(maxJobs('two')).toBe(4);
  });

  it('opens archives up to 100 MB by default, ARCHIVE_MAX_MB 10-1024 when set (RT-1621)', () => {
    const mb = 1024 * 1024;
    expect(archiveLimit(undefined)).toBe(100 * mb);
    expect(archiveLimit('400')).toBe(400 * mb);
    expect(archiveLimit('5000')).toBe(1024 * mb);
    expect(archiveLimit('5')).toBe(100 * mb);
    expect(archiveLimit('big')).toBe(100 * mb);
  });

  it('reads a file listing whole: its cap holds 20 000 long paths, far above the command output cap (RT-1621)', () => {
    expect(LIMITS.treeBytes).toBeGreaterThanOrEqual(LIMITS.treePaths * 200);
    expect(LIMITS.treeBytes).toBeGreaterThan(LIMITS.outputBytes);
  });

  it('puts the baked toolchains on PATH and every package cache under one shared dir (RT-1621)', () => {
    const env = jobEnv('/work/j/home', {}, { tools: '/opt/mise', cache: '/cache', work: '/work' });
    expect(env.PATH.split(':')).toContain('/opt/mise/shims');
    expect(env).toMatchObject({
      MISE_DATA_DIR: '/opt/mise', MISE_CACHE_DIR: '/cache/mise', MISE_TRUSTED_CONFIG_PATHS: '/work',
      COREPACK_HOME: '/cache/corepack', npm_config_store_dir: '/cache/pnpm-store', npm_config_cache: '/cache/npm',
      GOMODCACHE: '/cache/go/mod', GOCACHE: '/cache/go/build', NUGET_PACKAGES: '/cache/nuget', DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    });
    expect(Object.values(env).some((v) => /\/work\/j\/home\/\.cache/.test(String(v)))).toBe(false);
  });

  // RT-1621: a job the hub paused between cron ticks keeps its workspace while it is touched; the machine idles out
  // only when no job is open.
  it('keeps an open job touched within KEEP_MINUTES and reaps it after, or after its maximum age', () => {
    const t = 1_000_000_000;
    const keep = { keepMs: 30 * 60_000, maxAgeMs: 6 * 3_600_000 };
    expect(reapable({ created: t, touched: t + 20 * 60_000, busy: false }, t + 45 * 60_000, keep)).toBe(false);
    expect(reapable({ created: t, touched: t + 20 * 60_000, busy: false }, t + 51 * 60_000, keep)).toBe(true);
    expect(reapable({ created: t, busy: false }, t + 31 * 60_000, keep)).toBe(true);
    expect(reapable({ created: t, touched: t + 6 * 3_600_000, busy: false }, t + 6 * 3_600_000 + 1, keep)).toBe(true);
    expect(reapable({ created: t, busy: true }, t + 7 * 3_600_000, keep)).toBe(false);
    expect(LIMITS.keepMs).toBe(30 * 60_000);
  });

  it('idles out only when no job is open', () => {
    expect(shouldIdleExit(1, 0, 3_600_000, 600_000)).toBe(false);
    expect(shouldIdleExit(0, 0, 3_600_000, 600_000)).toBe(true);
    expect(shouldIdleExit(0, 3_500_000, 3_600_000, 600_000)).toBe(false);
  });

  // RT-1621 review: a ship gate holds a project's deploy token, so it runs alone on the runner.
  it('opens a ship only on an empty runner and nothing while a ship is open or its gate runs', () => {
    expect(isShipJob('ship-4-mx1')).toBe(true);
    expect(isShipJob('job-ship-4')).toBe(false);
    expect(openRefusal('job-a1b2c3', [], { max: 4 })).toBeNull();
    expect(openRefusal('job-a1b2c3', ['job-x1', 'job-x2'], { max: 4 })).toBeNull();
    expect(openRefusal('job-a1b2c3', ['job-1', 'job-2', 'job-3', 'job-4'], { max: 4 })).toEqual([429, 'BUSY', 'Runner busy.']);
    expect(openRefusal('ship-1-ab', [], { max: 4 })).toBeNull();
    expect(openRefusal('ship-1-ab', ['job-x1'], { max: 4 })?.slice(0, 2)).toEqual([429, 'BUSY']);
    expect(openRefusal('job-a1b2c3', ['ship-1-ab'], { max: 4 })?.slice(0, 2)).toEqual([429, 'SHIPPING']);
    expect(openRefusal('ship-2-cd', ['ship-1-ab'], { max: 4 })?.slice(0, 2)).toEqual([429, 'SHIPPING']);
    // The gate still runs after its job was closed: nothing opens until it ends.
    expect(openRefusal('job-a1b2c3', [], { shipping: true, max: 4 })?.slice(0, 2)).toEqual([429, 'SHIPPING']);
  });

  // Never run SWEEP on a dev machine: it kills every process of the user that runs it.
  it('the sweep kills the job user\'s other processes and makes the ship tmp dir', () => {
    expect(SWEEP).toMatch(/^kill -s KILL -1 /);
    expect(SWEEP).toContain('mkdir -p -- "$1/tmp"');
  });

  it('a ship cache dir replaces every shared cache path', () => {
    const env = jobEnv('/work/s/home', {}, { cache: '/work/s/cache' });
    const paths = Object.values(env).map(String).filter((v) => v.startsWith('/'));
    expect(paths.some((v) => v.startsWith('/cache'))).toBe(false);
    expect(env).toMatchObject({ COREPACK_HOME: '/work/s/cache/corepack', GOMODCACHE: '/work/s/cache/go/mod', MISE_DATA_DIR: '/opt/mise' });
  });

  it('mounts secondary repos under hub-repos with safe names, and keeps them out of the main checkout (RT-1626)', () => {
    expect(MOUNT_ROOT).toBe('hub-repos');
    for (const ok of ['acme-pms', 'docs', 'a.b_c']) expect(mountName(ok), ok).toBe(ok);
    for (const no of ['', '..', '.git', 'A', 'a/b', '-x', 'x'.repeat(41), 3]) expect(mountName(no), String(no)).toBeNull();
    expect(mainPathspec(0)).toEqual([]);
    expect(mainPathspec(2)).toEqual(['--', '.', ':(exclude)hub-repos']);
    expect(mountedPaths('acme-pms', ['src/A.cs'])).toEqual(['hub-repos/acme-pms/src/A.cs']);
  });
});
