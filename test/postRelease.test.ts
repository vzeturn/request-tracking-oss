import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { TOOLS } from '../src/mcp/tools';
import {
  DEFAULT_THRESHOLDS, EXPIRY_GRACE_MINUTES, checkWatch, confirmRollback, decideCanary, isDue, isOverdue, parseThresholds,
  runCheck, runPostReleaseWatch, startWatch, watchStatus, type Signals,
} from '../src/services/postRelease';
import { checkProbeUrl, parseIssues, runProbes, setSyntheticProbe, sumStats, type Fetch, type ProbeRow } from '../src/services/postReleaseSignals';
import { versionsOf } from '../src/services/postReleaseIncident';
import { createRequest } from '../src/services/requests';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const T = DEFAULT_THRESHOLDS;
const MIN = 60_000;
const NOW = Date.parse('2026-11-24T10:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

const base: Signals = { probes: [], probe_fail_streak: 0, sentry: null, elapsed_minutes: 30, baseline_per_hour: 0 };
const bad = { url: 'https://app.example.com/health', ok: false, status: 500, expected: 200 };
const good = { ...bad, ok: true, status: 200 };
const issue = (events: number, id = '1') => ({ id, short_id: `RT-${id}`, title: 'TypeError', events, link: `https://de.sentry.io/issues/${id}/`, first_seen: '' });

describe('canary decision matrix (pure)', () => {
  const cases: Array<[string, Partial<Signals>, 'healthy' | 'regressed']> = [
    ['nothing observed', {}, 'healthy'],
    ['all probes pass', { probes: [good] }, 'healthy'],
    ['probe failed once (streak below min)', { probes: [bad], probe_fail_streak: 1 }, 'healthy'],
    ['probe failed at the streak minimum', { probes: [bad], probe_fail_streak: 2 }, 'regressed'],
    ['streak high but the probe now passes', { probes: [good], probe_fail_streak: 5 }, 'healthy'],
    ['new issue below the event floor', { sentry: { issues: [issue(2)], events: 2 } }, 'healthy'],
    ['new issue exactly at the event floor', { sentry: { issues: [issue(3)], events: 3 } }, 'regressed'],
    ['no new issues, few events', { sentry: { issues: [], events: 9 }, baseline_per_hour: 0 }, 'healthy'],
    // 30 min elapsed: 10 events = 20/h; baseline 10/h * factor 2 = 20/h limit -> equal is NOT above.
    ['rate exactly at the limit', { sentry: { issues: [], events: 10 }, baseline_per_hour: 10 }, 'healthy'],
    ['rate just above the limit', { sentry: { issues: [], events: 11 }, baseline_per_hour: 10 }, 'regressed'],
    ['rate above limit but under the noise floor', { sentry: { issues: [], events: 9 }, baseline_per_hour: 0 }, 'healthy'],
    ['zero baseline, floor reached', { sentry: { issues: [], events: 10 }, baseline_per_hour: 0 }, 'regressed'],
    ['sentry unreachable (null) says nothing', { sentry: null, probes: [good] }, 'healthy'],
  ];
  it.each(cases)('%s', (_name, patch, verdict) => {
    expect(decideCanary({ ...base, ...patch }, T).verdict).toBe(verdict);
  });

  it('floors elapsed time at 5 minutes so a fresh release is not extrapolated', () => {
    // 10 events at 1 minute: floored to 5 min = 120/h; baseline 60/h * 2 = 120/h -> equal, healthy.
    const sentry = { issues: [], events: 10 };
    expect(decideCanary({ ...base, sentry, elapsed_minutes: 1, baseline_per_hour: 60 }, T).verdict).toBe('healthy');
    expect(decideCanary({ ...base, sentry, elapsed_minutes: 1, baseline_per_hour: 59 }, T).verdict).toBe('regressed');
  });

  it('honours the issue limit and collects every reason with its evidence', () => {
    const loose = { ...T, new_issue_limit: 1 };
    expect(decideCanary({ ...base, sentry: { issues: [issue(5)], events: 5 } }, loose).verdict).toBe('healthy');
    const d = decideCanary({ probes: [bad], probe_fail_streak: 3, sentry: { issues: [issue(5, 'a'), issue(9, 'b')], events: 40 }, elapsed_minutes: 30, baseline_per_hour: 1 }, T);
    expect(d.verdict).toBe('regressed');
    expect(d.reasons).toHaveLength(3);
    expect(d.probe_failures).toHaveLength(1);
    expect(d.new_issues.map((i) => i.id)).toEqual(['a', 'b']);
    expect(d.error_rate?.events).toBe(40);
  });
});

describe('thresholds, schedule and parsers', () => {
  it('parseThresholds keeps defaults for bad input and takes sane overrides', () => {
    expect(parseThresholds('')).toEqual(T);
    expect(parseThresholds('not json')).toEqual(T);
    expect(parseThresholds('[1,2]')).toEqual(T);
    expect(parseThresholds('{"probe_streak_min":0,"error_factor":"3","new_issue_limit":-1}')).toEqual(T);
    expect(parseThresholds('{"probe_streak_min":3,"new_issue_limit":0,"error_factor":1.5}')).toEqual({ ...T, probe_streak_min: 3, error_factor: 1.5 });
  });

  it('isDue and isOverdue at their boundaries', () => {
    const exp = NOW + 60 * MIN;
    expect(isDue(null, NOW, 5, exp)).toBe(true);
    expect(isDue(NOW - 5 * MIN + 1, NOW, 5, exp)).toBe(false);
    expect(isDue(NOW - 5 * MIN, NOW, 5, exp)).toBe(true);
    expect(isDue(exp - 2 * MIN, exp - 1, 5, exp)).toBe(false);
    expect(isDue(exp - 1, exp, 5, exp)).toBe(true); // window ended: final check
    expect(isOverdue(exp + EXPIRY_GRACE_MINUTES * MIN - 1, exp)).toBe(false);
    expect(isOverdue(exp + EXPIRY_GRACE_MINUTES * MIN, exp)).toBe(true);
  });

  it('checkProbeUrl accepts public https only', () => {
    expect(checkProbeUrl('https://app.example.com/health#x')).toBe('https://app.example.com/health');
    const refused = [
      'http://app.example.com', 'ftp://app.example.com', 'not a url', '', 'https://user:pw@app.example.com/', 'https://app.example.com/?token=abc',
      'https://localhost/', 'https://api.localhost/', 'https://10.0.0.5/', 'https://[::1]/', 'https://127.1/', 'https://2130706433/', 'https://0x7f000001/',
      'https://intranet/', 'https://db.internal/', 'https://printer.local/', `https://a.example.com/${'x'.repeat(300)}`,
    ];
    for (const url of refused) expect(() => checkProbeUrl(url), url).toThrow();
  });

  it('parseIssues and sumStats are strict about shape', () => {
    expect(parseIssues([{ id: '9', shortId: 'A-9', title: 'Boom', count: '12', permalink: 'https://x/9', firstSeen: 't' }, { title: 'no id' }, null]))
      .toEqual([{ id: '9', short_id: 'A-9', title: 'Boom', events: 12, link: 'https://x/9', first_seen: 't' }]);
    expect(parseIssues([{ id: '1', count: 'abc' }])[0]?.events).toBe(0);
    expect(() => parseIssues({ detail: 'nope' })).toThrow();
    expect(sumStats([[1, 3], [2, '4'], [3, -5], 'x'])).toBe(7);
    expect(() => sumStats('x')).toThrow();
  });

  it('versionsOf reads the Cloudflare version and an optional Fly release', () => {
    expect(versionsOf({ predicate: { runDetails: { metadata: { invocationId: 'cf-1' }, byproducts: [{ name: 'fly-release', annotations: { release: 41 } }] } } }))
      .toEqual({ cloudflare_version_id: 'cf-1', fly_release: '41' });
    expect(versionsOf({})).toEqual({ cloudflare_version_id: null, fly_release: null });
    expect(versionsOf(null)).toEqual({ cloudflare_version_id: null, fly_release: null });
  });
});

// ---------- DB flows ----------

function migrate(env: Env): void {
  const raw = (env.DB as unknown as { raw: { exec: (sql: string) => void; prepare: (sql: string) => { get: () => unknown } } }).raw;
  // test/d1.ts may list the migration once the slices are merged; apply it only when the table is not there yet.
  if (raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'post_release_watch'").get()) return;
  raw.exec(readFileSync(new URL('../migrations/0125_post_release.sql', import.meta.url), 'utf8'));
}
const exec = (env: Env, sql: string): void => (env.DB as unknown as { raw: { exec: (s: string) => void } }).raw.exec(sql);

function setup(overrides: Partial<Env> = {}): Env {
  const env = testEnv(overrides);
  migrate(env);
  return env;
}

async function delivered(env: Env, status = 'delivered'): Promise<number> {
  const created = await createRequest(ctxOf(env, OWNER), FEATURE);
  exec(env, `UPDATE requests SET status = '${status}' WHERE id = ${created.id}`);
  return created.id;
}

/** A signed-deploy row (+ R2 statement) linked to the requests. */
const uuidOf = (name: string): string => `00000000-0000-4000-8000-${[...name].map((c) => c.charCodeAt(0).toString(16)).join('').padEnd(12, '0').slice(0, 12)}`;
async function deploy(env: Env, name: string, commit: string, at: number, links: number[], cfVersion = `cf-${name}`): Promise<void> {
  const id = uuidOf(name);
  const payload = btoa(JSON.stringify({ predicate: { runDetails: { metadata: { invocationId: cfVersion } } } }));
  await env.FILES.put(`evidence/${id}.dsse.json`, new TextEncoder().encode(JSON.stringify({ payloadType: 'x', payload, signatures: [] })).buffer as ArrayBuffer);
  exec(env, `INSERT INTO evidence_bundles (id, kind, project_id, request_id, commit_sha, digest, key_id, r2_key, created_by, created_at)
    VALUES ('${id}', 'deploy', 'pad-order', NULL, '${commit}', 'd', 'k', 'evidence/${id}.dsse.json', 'deploy:test', '${iso(at)}')`);
  for (const link of links) exec(env, `INSERT INTO evidence_links (bundle_id, request_id) VALUES ('${id}', ${link})`);
}

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

interface World { hits: string[]; sentryIssues: unknown[]; sentryEvents: number; status: number; throwProbe: boolean; sentryDown: boolean }
function world(over: Partial<World> = {}): { w: World; fetcher: Fetch } {
  const w: World = { hits: [], sentryIssues: [], sentryEvents: 0, status: 200, throwProbe: false, sentryDown: false, ...over };
  const fetcher: Fetch = async (url) => {
    w.hits.push(url);
    if (url.startsWith('https://de.sentry.io/')) {
      if (w.sentryDown) return new Response('boom', { status: 503 });
      if (url.includes('/issues/')) return Response.json(w.sentryIssues);
      return Response.json([[1, w.sentryEvents]]);
    }
    if (w.throwProbe) throw new Error('network down');
    return new Response('ok', { status: w.status });
  };
  return { w, fetcher };
}

const SENTRY = { SENTRY_AUTH_TOKEN: 'tok', SENTRY_ORG: 'sr' } as Partial<Env>;
async function probe(env: Env, url = 'https://app.example.com/health'): Promise<void> {
  await setSyntheticProbe(ctxOf(env, OWNER), { project: 'pad-order', url });
}
const incidents = (env: Env): Promise<{ results: Array<{ id: number; status: string; priority: string; type: string }> }> =>
  env.DB.prepare("SELECT id, status, priority, type FROM requests WHERE origin = 'ai_upgrade' ORDER BY id").all();

describe('start_post_release_watch', () => {
  it('needs a delivered request, a deploy and staff', async () => {
    const env = setup();
    const open = await createRequest(ctxOf(env, OWNER), FEATURE);
    await expect(startWatch(env, { requestId: open.id, nowMs: NOW })).rejects.toMatchObject({ status: 400 });
    const id = await delivered(env);
    await expect(startWatch(env, { requestId: id, nowMs: NOW })).rejects.toMatchObject({ status: 400 }); // no deploy evidence
    await expect(startWatch(env, { requestId: id, windowMinutes: 4, deployRef: COMMIT_A, nowMs: NOW })).rejects.toMatchObject({ status: 400 });
    await expect(startWatch(env, { requestId: 9999, nowMs: NOW })).rejects.toMatchObject({ status: 404 });
    await expect(watchStatus(ctxOf(env, PARTNER), { project: 'pad-order' })).rejects.toMatchObject({ status: 403 });
    await expect(runCheck(ctxOf(env, PARTNER), id)).rejects.toMatchObject({ status: 403 });
  });

  it('is idempotent per deploy, takes the deploy from evidence and refuses a stale one', async () => {
    const env = setup();
    const id = await delivered(env);
    await deploy(env, 'old', COMMIT_A, NOW - 30 * 3_600_000, [id]);
    await expect(startWatch(env, { requestId: id, nowMs: NOW })).rejects.toMatchObject({ status: 400 });
    await deploy(env, 'new', COMMIT_B, NOW - 10 * MIN, [id]);
    const first = await startWatch(env, { requestId: id, windowMinutes: 30, nowMs: NOW });
    expect(first.created).toBe(true);
    expect(first.watch).toMatchObject({ state: 'watching', deploy_ref: COMMIT_B, window_minutes: 30, expires_at: iso(NOW + 30 * MIN) });
    const again = await startWatch(env, { requestId: id, nowMs: NOW + MIN });
    expect(again.created).toBe(false);
    expect(again.watch.id).toBe(first.watch.id);
  });

  it('can watch a deploy without evidence by its commit, and takes the baseline from Sentry', async () => {
    const env = setup(SENTRY);
    const id = await delivered(env, 'accepted');
    const { fetcher } = world({ sentryEvents: 48 });
    const { watch } = await startWatch(env, { requestId: id, deployRef: COMMIT_A.toUpperCase(), fetcher, nowMs: NOW });
    expect(watch.deploy_ref).toBe(COMMIT_A);
    expect(watch.baseline_error_rate).toBe(2); // 48 events / 24 h
  });
});

describe('check, regression and the single incident', () => {
  async function started(over: Partial<World> = {}, envOver: Partial<Env> = SENTRY) {
    const env = setup(envOver);
    const id = await delivered(env);
    await deploy(env, 'dep-prev', COMMIT_A, NOW - 5 * 3_600_000, []);
    await deploy(env, 'dep-new', COMMIT_B, NOW - 5 * MIN, [id]);
    await probe(env);
    const wd = world(over);
    const { watch } = await startWatch(env, { requestId: id, windowMinutes: 60, fetcher: wd.fetcher, nowMs: NOW });
    return { env, id, watch, ...wd };
  }
  const row = (env: Env, id: number) => env.DB.prepare('SELECT * FROM post_release_watch WHERE id = ?').bind(id).first<Record<string, unknown>>();

  it('stays watching while healthy and ends healthy at the window end', async () => {
    const { env, id, watch, fetcher } = await started();
    const c1 = await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 10 * MIN });
    expect(c1).toMatchObject({ checked: true, watch: { state: 'watching', checks: 1 } });
    const end = await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 60 * MIN });
    expect(end.watch).toMatchObject({ state: 'healthy', checks: 2 });
    const done = await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 61 * MIN });
    expect(done).toMatchObject({ checked: false, watch: { state: 'healthy', checks: 2, id: watch.id } });
    expect((await incidents(env)).results).toHaveLength(0);
  });

  it('a single failed check is a blip, two in a row regress and file ONE urgent incident with a rollback plan', async () => {
    const { env, id, w, fetcher } = await started();
    w.status = 500;
    expect((await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 5 * MIN })).watch.state).toBe('watching');
    w.status = 200;
    expect((await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 10 * MIN })).watch.state).toBe('watching'); // streak reset
    w.status = 500;
    await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 15 * MIN });
    const hit = await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 20 * MIN });
    expect(hit.watch.state).toBe('regressed');
    expect(hit.watch.reason).toContain('probe');
    const inc = (await incidents(env)).results;
    expect(inc).toHaveLength(1);
    expect(inc[0]).toMatchObject({ type: 'bug', priority: 'urgent', status: 'approved' });
    expect(hit.watch.incident_request).toMatch(/^RT-/);
    expect(hit.watch.rollback_plan).toMatchObject({
      available: true, execute_by: 'deploying session or iMac', to: { commit: COMMIT_A, cloudflare_version_id: 'cf-dep-prev' },
    });
    expect(hit.watch.rollback_plan?.steps.join(' ')).toContain('wrangler rollback cf-dep-prev');
    // Further checks and ticks never file another incident or change the state.
    const more = await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 25 * MIN });
    expect(more.checked).toBe(false);
    await runPostReleaseWatch(env, NOW + 30 * MIN, { fetcher });
    expect((await incidents(env)).results).toHaveLength(1);
    const description = await env.DB.prepare('SELECT description FROM requests WHERE id = ?').bind(inc[0]?.id).first<string>('description');
    expect(description).toContain('KHÔNG tự chạy');
    expect(description).toContain('https://app.example.com/health');
  });

  it('two racing checks settle once: the loser sees 0 changed rows and files nothing', async () => {
    const { env, id, w, fetcher } = await started();
    w.status = 500;
    await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 5 * MIN }); // streak 1
    const stale = await row(env, (await watchStatus(ctxOf(env, OWNER), { requestId: id })).watches[0]?.id as number);
    const [a, b] = await Promise.all([
      checkWatch(env, stale as never, { fetcher, now: NOW + 10 * MIN }),
      checkWatch(env, stale as never, { fetcher, now: NOW + 10 * MIN }),
    ]);
    expect([a.state, b.state]).toEqual(['regressed', 'regressed']);
    expect((await incidents(env)).results).toHaveLength(1);
  });

  it('new Sentry issues and a rate above baseline regress at once (no probe needed)', async () => {
    const env = setup(SENTRY);
    const id = await delivered(env);
    await deploy(env, 'dep', COMMIT_B, NOW - 2 * MIN, [id]);
    const { w, fetcher } = world({ sentryEvents: 0 });
    await startWatch(env, { requestId: id, fetcher, nowMs: NOW });
    w.sentryIssues = [{ id: '77', shortId: 'HUB-77', title: 'TypeError in checkout', count: '14', permalink: 'https://de.sentry.io/issues/77/', firstSeen: iso(NOW) }];
    w.sentryEvents = 14;
    const out = await runCheck(ctxOf(env, OWNER), id, { fetcher, now: NOW + 12 * MIN });
    expect(out.watch.state).toBe('regressed');
    const url = w.hits.find((h) => h.includes('/issues/'));
    expect(decodeURIComponent(url ?? '')).toContain('firstSeen:>');
    const [inc] = (await incidents(env)).results;
    const text = await env.DB.prepare('SELECT description FROM requests WHERE id = ?').bind(inc?.id).first<string>('description');
    expect(text).toContain('HUB-77');
    expect(text).toContain('https://de.sentry.io/issues/77/');
    expect(text).toContain('Tỉ lệ lỗi');
  });

  it('two watches of the same deploy share one incident', async () => {
    const env = setup(SENTRY);
    const a = await delivered(env);
    const b = await delivered(env);
    await deploy(env, 'dep', COMMIT_B, NOW - MIN, [a, b]);
    await probe(env);
    const { w, fetcher } = world({ status: 500 });
    await startWatch(env, { requestId: a, fetcher, nowMs: NOW });
    await startWatch(env, { requestId: b, fetcher, nowMs: NOW });
    for (const at of [5, 10]) for (const id of [a, b]) await runCheck(ctxOf(env, OWNER), id, { fetcher, now: NOW + at * MIN });
    expect(w.hits.length).toBeGreaterThan(0);
    const states = (await watchStatus(ctxOf(env, OWNER), { project: 'pad-order' })).watches.map((x) => x.state);
    expect(states).toEqual(['regressed', 'regressed']);
    expect((await incidents(env)).results).toHaveLength(1);
  });

  it('a failed incident filing is retried by the tick, never duplicated, and surfaces as a job failure', async () => {
    const { env, id, w, fetcher } = await started();
    w.status = 500;
    await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 5 * MIN });
    // Filing the incident fails while the watch is already regressed.
    exec(env, "CREATE TRIGGER block_incident BEFORE INSERT ON requests WHEN NEW.origin = 'ai_upgrade' BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    await expect(runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 10 * MIN })).rejects.toThrow(/blocked/);
    let current = (await watchStatus(ctxOf(env, OWNER), { requestId: id })).watches[0];
    expect(current).toMatchObject({ state: 'regressed', incident_request: null });
    await expect(runPostReleaseWatch(env, NOW + 11 * MIN, { fetcher })).rejects.toThrow(/post_release_watch/);
    exec(env, 'DROP TRIGGER block_incident');
    const report = await runPostReleaseWatch(env, NOW + 12 * MIN, { fetcher });
    expect(report.incidents_retried).toBe(1);
    current = (await watchStatus(ctxOf(env, OWNER), { requestId: id })).watches[0];
    expect(current?.incident_request).toMatch(/^RT-/);
    await runPostReleaseWatch(env, NOW + 13 * MIN, { fetcher });
    expect((await incidents(env)).results).toHaveLength(1);
  });

  it('gives up retrying after the attempt cap but leaves the state terminal', async () => {
    const { env, id, w, fetcher } = await started();
    w.status = 500;
    await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 5 * MIN });
    exec(env, "CREATE TRIGGER block_incident BEFORE INSERT ON requests WHEN NEW.origin = 'ai_upgrade' BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    await expect(runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 10 * MIN })).rejects.toThrow();
    for (let i = 0; i < 8; i += 1) await runPostReleaseWatch(env, NOW + (11 + i) * MIN, { fetcher }).then(() => 'ok', (error: unknown) => String(error));
    const attempts = await env.DB.prepare('SELECT incident_attempts AS n FROM post_release_watch WHERE request_id = ?').bind(id).first<number>('n');
    expect(attempts).toBe(5);
  });

  it('a Sentry outage is no signal: probes alone still decide, and no-signal windows expire instead of passing', async () => {
    const { env, id, fetcher } = await started({ sentryDown: true });
    const end = await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 60 * MIN });
    expect(end.watch.state).toBe('healthy'); // the probe answered
    const bare = setup();
    const rid = await delivered(bare);
    await startWatch(bare, { requestId: rid, deployRef: COMMIT_B, nowMs: NOW });
    const closed = await runCheck(ctxOf(bare, AGENT), rid, { fetcher: world().fetcher, now: NOW + 60 * MIN });
    expect(closed.watch).toMatchObject({ state: 'expired' });
    expect(closed.watch.reason).toContain('no signal');
  });

  it('a probe that throws counts as a failure after its retries', async () => {
    const { env, id, w, fetcher } = await started();
    w.throwProbe = true;
    await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 5 * MIN });
    const out = await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 10 * MIN });
    expect(out.watch.state).toBe('regressed');
    expect(w.hits.filter((h) => h.startsWith('https://app.example.com')).length).toBe(4); // 2 checks x 2 attempts
  });

  it('confirm_rollback moves regressed to rolled_back once and refuses any other state', async () => {
    const { env, id, w, fetcher } = await started();
    await expect(confirmRollback(ctxOf(env, AGENT), id)).rejects.toMatchObject({ status: 409 });
    w.status = 500;
    await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 5 * MIN });
    await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 10 * MIN });
    await expect(confirmRollback(ctxOf(env, PARTNER), id)).rejects.toMatchObject({ status: 403 });
    expect((await confirmRollback(ctxOf(env, AGENT), id)).state).toBe('rolled_back');
    await expect(confirmRollback(ctxOf(env, AGENT), id)).rejects.toMatchObject({ status: 409 });
    await expect(confirmRollback(ctxOf(env, AGENT), 424242)).rejects.toMatchObject({ status: 404 });
  });

  it('plan without an earlier deploy says so instead of inventing a target', async () => {
    const env = setup();
    const id = await delivered(env);
    await deploy(env, 'only', COMMIT_B, NOW - MIN, [id]);
    await probe(env);
    const { w, fetcher } = world({ status: 503 });
    await startWatch(env, { requestId: id, fetcher, nowMs: NOW });
    await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 5 * MIN });
    const out = await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 10 * MIN });
    expect(w.status).toBe(503);
    expect(out.watch.rollback_plan).toMatchObject({ available: false, to: null });
  });
});

describe('rollback plan failure', () => {
  it('still records regressed with an empty plan and opens the incident when the plan cannot be built', async () => {
    const env = setup(SENTRY);
    const id = await delivered(env);
    await deploy(env, 'dep-prev', COMMIT_A, NOW - 5 * 3_600_000, []);
    await deploy(env, 'dep-new', COMMIT_B, NOW - 5 * MIN, [id]);
    await probe(env);
    const { w, fetcher } = world();
    await startWatch(env, { requestId: id, windowMinutes: 60, fetcher, nowMs: NOW });
    // The plan reads the deploy evidence: with that table gone buildRollbackPlan throws.
    exec(env, 'ALTER TABLE evidence_bundles RENAME TO evidence_bundles_gone');
    w.status = 500;
    await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 5 * MIN });
    const out = await runCheck(ctxOf(env, AGENT), id, { fetcher, now: NOW + 10 * MIN });
    expect(out.watch.state).toBe('regressed');
    expect(out.watch.rollback_plan).toMatchObject({ available: false, to: null, steps: [] });
    expect(out.watch.incident_request).toMatch(/^RT-/);
    expect((await incidents(env)).results).toHaveLength(1);
  });
});

describe('cron tick', () => {
  it('auto-starts a watch for a fresh signed deploy of a delivered request, once per deploy', async () => {
    const env = setup();
    const a = await delivered(env);
    const b = await delivered(env);
    await deploy(env, 'dep', COMMIT_B, NOW - 5 * MIN, [a, b]);
    const { fetcher } = world();
    // No probe and no Sentry: nothing to observe, no watch.
    expect((await runPostReleaseWatch(env, NOW, { fetcher })).started).toBe(0);
    await probe(env);
    expect((await runPostReleaseWatch(env, NOW, { fetcher })).started).toBe(1);
    expect((await runPostReleaseWatch(env, NOW + MIN, { fetcher })).started).toBe(0);
    const rows = await env.DB.prepare('SELECT request_id FROM post_release_watch').all<{ request_id: number }>();
    expect(rows.results.map((r) => r.request_id)).toEqual([a]);
  });

  it('checks only due watches', async () => {
    const env = setup();
    const id = await delivered(env);
    await deploy(env, 'dep', COMMIT_B, NOW - MIN, [id]);
    await probe(env);
    const { fetcher } = world();
    await runPostReleaseWatch(env, NOW, { fetcher }); // starts and checks (never checked -> due)
    expect((await runPostReleaseWatch(env, NOW + 2 * MIN, { fetcher })).checked).toBe(0);
    expect((await runPostReleaseWatch(env, NOW + 5 * MIN, { fetcher })).checked).toBe(1);
  });

  it('every watch reaches a terminal state: final check at the window end, forced expiry past the grace', async () => {
    const env = setup();
    const a = await delivered(env);
    const b = await delivered(env);
    await probe(env);
    await startWatch(env, { requestId: a, deployRef: COMMIT_A, windowMinutes: 10, nowMs: NOW });
    await startWatch(env, { requestId: b, deployRef: COMMIT_B, windowMinutes: 10, nowMs: NOW });
    const { fetcher } = world();
    // Window ends: a final check settles both as healthy (the probe answered).
    const ended = await runPostReleaseWatch(env, NOW + 10 * MIN, { fetcher });
    expect(ended).toMatchObject({ checked: 2, settled: 2, expired: 0 });
    // A watch whose checks never ran (cron outage) is closed past window + grace without a check.
    const c = await delivered(env);
    await startWatch(env, { requestId: c, deployRef: 'c'.repeat(40), windowMinutes: 5, nowMs: NOW });
    const late = await runPostReleaseWatch(env, NOW + (5 + EXPIRY_GRACE_MINUTES) * MIN, { fetcher });
    expect(late.expired).toBe(1);
    const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM post_release_watch WHERE state = 'watching'").first<number>('n');
    expect(open).toBe(0);
  });

  it('one failing watch does not stop the others and the tick reports it', async () => {
    const env = setup();
    const a = await delivered(env);
    const b = await delivered(env);
    await probe(env);
    await startWatch(env, { requestId: a, deployRef: COMMIT_A, nowMs: NOW });
    await startWatch(env, { requestId: b, deployRef: COMMIT_B, nowMs: NOW });
    exec(env, `UPDATE post_release_watch SET release_at = 'not a date' WHERE request_id = ${a}`);
    exec(env, "CREATE TRIGGER block_check BEFORE UPDATE ON post_release_watch WHEN OLD.release_at = 'not a date' BEGIN SELECT RAISE(ABORT, 'broken'); END");
    await expect(runPostReleaseWatch(env, NOW + 5 * MIN, { fetcher: world().fetcher })).rejects.toThrow(/broken/);
    const checked = await env.DB.prepare('SELECT checks FROM post_release_watch WHERE request_id = ?').bind(b).first<number>('checks');
    expect(checked).toBe(1);
  });
});

describe('synthetic probes and tools', () => {
  it('set_synthetic_probe validates, upserts, switches off and caps active probes', async () => {
    const env = setup();
    const owner = ctxOf(env, OWNER);
    const url = 'https://app.example.com/health';
    expect((await setSyntheticProbe(owner, { project: 'pad-order', url })).created).toBe(true);
    const again = await setSyntheticProbe(ctxOf(env, AGENT), { project: 'pad-order', url, expect_status: 204, interval_minutes: 2 });
    expect(again).toMatchObject({ created: false, probe: { expect_status: 204, interval_minutes: 2, active: 1 } });
    expect((await setSyntheticProbe(owner, { project: 'pad-order', url, active: false })).probe.active).toBe(0);
    await expect(setSyntheticProbe(ctxOf(env, PARTNER), { project: 'pad-order', url })).rejects.toMatchObject({ status: 403 });
    const refused: Array<Record<string, unknown>> = [
      { project: 'nope', url }, { project: '', url }, { project: 'pad-order', url: 'http://x.example.com' },
      { project: 'pad-order', url, expect_status: 99 }, { project: 'pad-order', url, expect_status: 200.5 },
      { project: 'pad-order', url, interval_minutes: 0 }, { project: 'pad-order', url, interval_minutes: 61 }, { project: 'pad-order', url, active: 'yes' },
    ];
    for (const input of refused) await expect(setSyntheticProbe(owner, input), JSON.stringify(input)).rejects.toMatchObject({ status: 400 });
    for (let i = 0; i < 10; i += 1) await setSyntheticProbe(owner, { project: 'pad-order', url: `https://app.example.com/p${i}` });
    await expect(setSyntheticProbe(owner, { project: 'pad-order', url: 'https://app.example.com/p11' })).rejects.toMatchObject({ status: 400 });
    // Updating an already active probe at the cap is still fine.
    await expect(setSyntheticProbe(owner, { project: 'pad-order', url: 'https://app.example.com/p3', expect_status: 301 })).resolves.toBeTruthy();
  });

  it('runProbes retries once, passes on the second attempt and judges a redirect as itself', async () => {
    let n = 0;
    const flaky: Fetch = async () => (++n === 1 ? new Response('x', { status: 502 }) : new Response('ok', { status: 200 }));
    const row: ProbeRow = { id: 1, project_id: 'p', url: 'https://a.example.com/', expect_status: 200, interval_minutes: 5, active: 1 };
    expect((await runProbes(flaky, [row]))[0]).toMatchObject({ ok: true, status: 200 });
    const redirect: Fetch = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.net/' } });
    expect((await runProbes(redirect, [row]))[0]).toMatchObject({ ok: false, status: 302 });
    expect((await runProbes(redirect, [{ ...row, expect_status: 302 }]))[0]?.ok).toBe(true);
  });

  it('registers the MCP tools, owner/agent only, and the cloud pass cannot set probes', async () => {
    const names = ['start_post_release_watch', 'post_release_status', 'run_post_release_check', 'confirm_rollback', 'set_synthetic_probe'];
    for (const name of names) expect(TOOLS.some((t) => t.name === name), name).toBe(true);
    const cloud = readFileSync(new URL('../src/mcp/cloud.ts', import.meta.url), 'utf8');
    expect(cloud).toMatch(/DENIED = \[[^\]]*'set_synthetic_probe'/);
    expect(cloud).toMatch(/DENIED = \[[^\]]*'confirm_rollback'/);
    expect(cloud).not.toMatch(/DENIED = \[[^\]]*'(post_release_status|run_post_release_check|start_post_release_watch)'/);
    const env = setup();
    const tool = TOOLS.find((t) => t.name === 'start_post_release_watch');
    await expect(tool?.run(ctxOf(env, PARTNER), { id: 'RT-0001' })).rejects.toMatchObject({ status: 403 });
    await expect(tool?.run(ctxOf(env, AGENT), { id: 'bogus' })).rejects.toMatchObject({ status: 400 });
  });
});
