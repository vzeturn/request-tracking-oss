import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { alertText, fileAlert, parseAlert } from '../src/services/alertHooks';
import { createRequest } from '../src/services/requests';
import { KINDS, RECHECK_MS, classifyIncident, runRunbookSweep, runbookReport, startRunbook, stepsOf, type RunbookKind } from '../src/services/runbooks';
import { AGENT, FEATURE, ctxOf, testEnv } from './d1';

/** RT-1174: eight incident runbooks, the hub heals first and tells the owner only when the recheck fails. */

const T0 = Date.parse('2026-11-25T03:00:00Z');
const P = 'pad-order';
const pending: Promise<unknown>[] = [];
const defer = (work: Promise<unknown>) => { pending.push(work); };
const settle = async () => { await Promise.all(pending.splice(0)); };
const noSleep = async () => undefined;
const up: typeof fetch = async () => new Response('ok', { status: 200 });
const down: typeof fetch = async () => new Response('bad gateway', { status: 502 });

const SAMPLES: Record<RunbookKind, string> = {
  http_5xx: 'API trả 502 Bad Gateway',
  timeout: 'Gọi nhà cung cấp bị timeout',
  key_expired: 'Khoá VNPT hết hạn khoá, đăng nhập 401',
  sync_lag: 'Đồng bộ trễ 40 phút',
  db_slow: 'Database query chậm, latency cao',
  queue_backlog: 'Hàng đợi hóa đơn đầy, job kẹt',
  cert_expiry: 'Chứng chỉ TLS sắp hết hạn',
  backup_stale: 'Backup đêm qua không chạy',
};

async function incident(env: Env, title: string) {
  const detail = await createRequest(ctxOf(env, AGENT), { ...FEATURE, title: `Sự cố tự động: ${title}` }, { ownerDirect: true });
  return detail.id;
}
const runs = async (env: Env) => (await env.DB.prepare('SELECT kind, state, attempts, steps FROM runbook_runs ORDER BY id').all<{ kind: string; state: string; attempts: number; steps: string }>()).results;
const ownerAlerts = async (env: Env) => (await env.DB.prepare('SELECT playbook FROM owner_alerts').all<{ playbook: string }>()).results;
const addApp = (env: Env) => env.DB.prepare("INSERT INTO infra_apps (app, fly_org, project_id, role) VALUES ('pda-app', 'x', ?, 'app')").bind(P).run();

describe('runbook library', () => {
  it('has a runbook with safe steps for each of the 8 kinds and classifies a sample of each', () => {
    expect(KINDS).toHaveLength(8);
    for (const kind of KINDS) {
      expect(stepsOf(kind).length).toBeGreaterThan(0);
      expect(classifyIncident(SAMPLES[kind])).toBe(kind);
    }
    expect(classifyIncident('Khách phản ánh sai số lẻ trên hóa đơn')).toBeNull();
    expect(classifyIncident('Queue backlog: 3000 jobs stuck')).toBe('queue_backlog');
    for (const text of ['Order sync failed for 500 orders', 'Login latency 503 ms', 'request id 14012']) expect(classifyIncident(text)).toBeNull();
  });
});

describe('running a runbook', () => {
  it('heals a 502 that has cleared: comment on the request, no owner notice', async () => {
    const env = testEnv();
    await addApp(env);
    const id = await incident(env, '502 on API');
    const kind = await startRunbook(env, defer, { projectId: P, requestId: id, severity: 'critical', title: '502 on API', text: SAMPLES.http_5xx }, T0, { fetcher: up, sleep: noSleep });
    await settle();
    expect(kind).toBe('http_5xx');
    expect(await runs(env)).toMatchObject([{ kind: 'http_5xx', state: 'healed', attempts: 1 }]);
    expect(await ownerAlerts(env)).toHaveLength(0);
    const comment = await env.DB.prepare("SELECT body FROM comments WHERE request_id = ? AND body LIKE 'Runbook%'").bind(id).first<{ body: string }>();
    expect(comment?.body).toContain('tự chữa xong');
  });

  it('rechecks a 502 that persists, then fails and tells the owner once', async () => {
    const env = testEnv();
    await addApp(env);
    const id = await incident(env, '502 on API');
    await startRunbook(env, defer, { projectId: P, requestId: id, severity: 'critical', title: '502 on API', text: SAMPLES.http_5xx }, T0, { fetcher: down, sleep: noSleep });
    await settle();
    expect(await runs(env)).toMatchObject([{ state: 'checking', attempts: 1 }]);
    expect(await ownerAlerts(env)).toHaveLength(0);
    // Not due yet: nothing runs.
    expect(await runRunbookSweep(env, defer, T0 + 60_000, { fetcher: down, sleep: noSleep })).toMatchObject({ rechecked: 0 });
    expect(await runRunbookSweep(env, defer, T0 + RECHECK_MS, { fetcher: down, sleep: noSleep })).toMatchObject({ rechecked: 1, failed: 1 });
    expect(await runs(env)).toMatchObject([{ state: 'failed', attempts: 2 }]);
    expect(await ownerAlerts(env)).toEqual([{ playbook: 'incident_critical' }]);
  });

  it('heals on the recheck when the site comes back', async () => {
    const env = testEnv();
    await addApp(env);
    const id = await incident(env, '503');
    await startRunbook(env, defer, { projectId: P, requestId: id, severity: 'warning', title: '503', text: 'HTTP 503 Service Unavailable' }, T0, { fetcher: down, sleep: noSleep });
    await settle();
    expect(await runRunbookSweep(env, defer, T0 + RECHECK_MS, { fetcher: up, sleep: noSleep })).toMatchObject({ healed: 1, failed: 0 });
    expect(await runs(env)).toMatchObject([{ state: 'healed', attempts: 2 }]);
    expect(await ownerAlerts(env)).toHaveLength(0);
  });

  it('judges a sync lag by silence: healed when no repeat came, failed when the alert repeated', async () => {
    const env = testEnv();
    const quietId = await incident(env, 'sync a');
    const noisyId = await incident(env, 'sync b');
    for (const [id, fp] of [[quietId, 'a'], [noisyId, 'b']] as const) {
      await env.DB.prepare('INSERT INTO alert_incidents (project_id, fingerprint, request_id, count, first_at, last_at, last_comment_at) VALUES (?, ?, ?, 1, ?, ?, ?)')
        .bind(P, fp, id, new Date(T0).toISOString(), new Date(T0).toISOString(), new Date(T0).toISOString()).run();
      await startRunbook(env, defer, { projectId: P, requestId: id, severity: 'warning', title: 'sync', text: SAMPLES.sync_lag }, T0, {});
    }
    await settle();
    await env.DB.prepare("UPDATE alert_incidents SET last_at = ? WHERE fingerprint = 'b'").bind(new Date(T0 + 120_000).toISOString()).run();
    expect(await runRunbookSweep(env, defer, T0 + RECHECK_MS, {})).toMatchObject({ healed: 1, failed: 1 });
    const states = Object.fromEntries((await env.DB.prepare('SELECT request_id, state FROM runbook_runs').all<{ request_id: number; state: string }>()).results.map((r) => [r.request_id, r.state]));
    expect(states).toEqual({ [quietId]: 'healed', [noisyId]: 'failed' });
  });

  it('fails a key runbook while a kit key is revoked and heals once it is not', async () => {
    const env = testEnv();
    const id = await incident(env, 'key');
    await env.DB.prepare("INSERT INTO kit_key_meta (project_id, name, last_status) VALUES (?, 'VNPT_KEY', 'revoked')").bind(P).run();
    await startRunbook(env, defer, { projectId: P, requestId: id, severity: 'warning', title: 'key', text: SAMPLES.key_expired }, T0, {});
    await settle();
    expect((await runs(env))[0]).toMatchObject({ state: 'checking' });
    await env.DB.prepare("UPDATE kit_key_meta SET last_status = 'ok'").run();
    expect(await runRunbookSweep(env, defer, T0 + RECHECK_MS, {})).toMatchObject({ healed: 1 });
  });

  it('measures the self-heal rate per kind and in total', async () => {
    const env = testEnv();
    await addApp(env);
    for (const [fetcher, title] of [[up, 'a'], [up, 'b'], [down, 'c']] as const) {
      const id = await incident(env, title);
      await startRunbook(env, defer, { projectId: P, requestId: id, severity: 'warning', title, text: SAMPLES.http_5xx }, T0, { fetcher, sleep: noSleep });
    }
    await settle();
    await runRunbookSweep(env, defer, T0 + RECHECK_MS, { fetcher: down, sleep: noSleep });
    const report = await runbookReport(env, T0 + RECHECK_MS);
    expect(report.kinds).toHaveLength(8);
    expect(report.kinds.find((k) => k.kind === 'http_5xx')).toMatchObject({ runs: 3, healed: 2, failed: 1, heal_rate: 0.667 });
    expect(report.total).toMatchObject({ healed: 2, failed: 1, heal_rate: 0.667 });
  });
});

describe('failure paths', () => {
  it('never heals a backup or a project without kit keys by itself, and settles a crashed sweep run as failed with a notice', async () => {
    const env = testEnv();
    const b = await incident(env, 'backup');
    await startRunbook(env, defer, { projectId: P, requestId: b, severity: 'critical', title: 'backup', text: SAMPLES.backup_stale }, T0, {});
    const k = await incident(env, 'nokey');
    await startRunbook(env, defer, { projectId: P, requestId: k, severity: 'critical', title: 'nokey', text: SAMPLES.key_expired }, T0, {});
    await settle();
    expect(await runbookReport(env, T0)).toMatchObject({ total: { healed: 0 } });
    // Crash: a checking run whose request id is fine but whose kind is unknown to the library.
    await env.DB.prepare("UPDATE runbook_runs SET kind = 'bogus'").run();
    const out = await runRunbookSweep(env, defer, T0 + RECHECK_MS, {});
    expect(out).toMatchObject({ rechecked: 2, failed: 2 });
    expect((await runs(env)).every((r) => r.state === 'failed')).toBe(true);
    expect(await ownerAlerts(env)).toHaveLength(2);
  });
});

describe('alert intake with a runbook', () => {
  it('holds back the critical owner notice for a classified incident and keeps it for an unclassified one', async () => {
    const env = testEnv();
    const alert = (title: string, text: string) => parseAlert(alertText({ severity: 'critical', title, text, tenant: 't1' }));
    const a = await fileAlert(env, defer, P, alert('Đồng bộ trễ', 'Đồng bộ trễ 40 phút'), T0);
    const b = await fileAlert(env, defer, P, alert('Sai số lẻ hóa đơn', 'Khách báo sai số lẻ'), T0);
    await settle();
    expect(a.created && b.created).toBe(true);
    expect((await runs(env)).map((r) => r.kind)).toEqual(['sync_lag']);
    expect(await ownerAlerts(env)).toHaveLength(1);
  });
});
