import { describe, expect, it } from 'vitest';
import { KEYRING_PROJECT } from '../src/services/capabilityAutoSupply';
import { mergeKitSecrets } from '../src/services/cloudPass';
import { PAUSED_KEY, REPORT_KEY, proposalOf, TITLE_PREFIX, WEEK_KEY, runSecurityScan, scanRepo, secretFinding, severityOf } from '../src/services/securityScan';
import { getSetting, setSetting } from '../src/services/settings';
import { testEnv } from './d1';

/** RT-1177: weekly Dependabot + secret-scanning read of every repository, one request per repo by severity. */

const MONDAY = Date.parse('2026-11-23T03:00:00Z');
const WEDNESDAY = Date.parse('2026-11-25T03:00:00Z');

type Alerts = Record<string, { deps?: unknown[] | number; secrets?: unknown[] | number }>;
function github(alerts: Alerts) {
  const calls: string[] = [];
  const fetcher = (async (url: string) => {
    calls.push(url);
    const m = /repos\/([^/]+\/[^/]+)\/(dependabot|secret-scanning)\/alerts/.exec(url);
    const entry = m ? alerts[m[1]!] : undefined;
    const body = m?.[2] === 'dependabot' ? entry?.deps : entry?.secrets;
    if (typeof body === 'number' || body === undefined) return new Response('{}', { status: typeof body === 'number' ? body : 404 });
    return Response.json(body);
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}
const dep = (severity: string, name = 'lodash') => ({ security_advisory: { severity, summary: `${name} flaw` }, dependency: { package: { name }, manifest_path: 'pnpm-lock.yaml' }, html_url: 'https://github.com/x/y/security/dependabot/1' });
const leak = { secret_type_display_name: 'GitHub Personal Access Token', secret: 'ghp_SHOULD_NEVER_BE_STORED', html_url: 'https://github.com/x/y/security/secret-scanning/1' };

async function setup() {
  const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never);
  await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES (?, 'RT', 'sr', '', '', 1, 100, '2026-11-01T00:00:00.000Z')").bind(KEYRING_PROJECT).run();
  await mergeKitSecrets(env, KEYRING_PROJECT, { GH_TOKEN: 'tok' }, 'test');
  await env.DB.prepare("UPDATE projects SET github = '' WHERE 1 = 1").run();
  for (const [id, repo] of [['pad-order', 'o/crit'], ['sea-pms', 'o/high'], ['spa-membership', 'o/clean'], ['acme-einvoice', 'o/off']] as const) {
    await env.DB.prepare('INSERT INTO projects (id, name, org, description, repo_path, github, active, sort, created_at) VALUES (?, ?, \'sr\', \'\', \'\', ?, 1, 100, \'2026-11-01T00:00:00.000Z\') ON CONFLICT(id) DO UPDATE SET github = excluded.github, active = 1').bind(id, id, repo).run();
  }
  const rows = async () => (await env.DB.prepare('SELECT project_id, status, priority, title, description FROM requests WHERE title LIKE ? OR title LIKE ? ORDER BY project_id, id').bind(`${TITLE_PREFIX}%`, 'Khẩn cấp: bí mật bị lộ%').all<{ project_id: string; status: string; priority: string; title: string; description: string }>()).results;
  return { env, rows };
}
const ALERTS: Alerts = {
  'o/crit': { deps: [dep('critical'), dep('low')], secrets: [leak] },
  'o/high': { deps: [dep('high'), dep('medium')], secrets: [] },
  'o/clean': { deps: [], secrets: [] },
  'o/off': { deps: 403, secrets: 404 },
};

describe('severity and findings', () => {
  it('reads unknown severities as medium and keeps a leaked secret to type and link only', () => {
    expect(severityOf('critical')).toBe('critical');
    expect(severityOf('moderate')).toBe('medium');
    expect(severityOf(null)).toBe('medium');
    const f = secretFinding(leak);
    expect(f).toMatchObject({ kind: 'secret', severity: 'critical', label: 'GitHub Personal Access Token' });
    expect(JSON.stringify(f)).not.toContain('SHOULD_NEVER_BE_STORED');
  });
  it('reports a repository whose alerts cannot be read as unavailable, never clean', async () => {
    const r = await scanRepo('p', 'o/off', 'tok', github(ALERTS).fetcher);
    expect(r.status).toBe('unavailable');
    expect(r.reason).toContain('403');
    expect(await scanRepo('p', 'not a repo', 'tok', github(ALERTS).fetcher)).toMatchObject({ status: 'unavailable' });
  });
});

describe('medium rollup', () => {
  it('files a normal request for a repo whose worst alert is medium', () => {
    const r = { project: 'p', repo: 'o/p', status: 'ok', reason: '', counts: { critical: 0, high: 0, medium: 1, low: 0 }, secrets: 0, findings: [{ kind: 'dependency', severity: 'medium', label: 'vitest', where: '', url: '' }] } as const;
    const p = proposalOf(r as never, '2026-W48');
    expect(p.priority).toBe('normal');
    expect(p.title).toContain('mức trung bình');
    expect(p.description).toContain('vitest');
  });
});

describe('escalation and truncation', () => {
  it('does not fold a critical request onto an open high one, and flags a truncated list', async () => {
    const { env, rows } = await setup();
    const alerts: Alerts = { ...ALERTS, 'o/crit': { deps: [dep('high')], secrets: [] } };
    await runSecurityScan(env, MONDAY, github(alerts).fetcher);
    await setSetting(env, WEEK_KEY, '', 'x');
    await runSecurityScan(env, MONDAY + 7 * 86_400_000, github(ALERTS).fetcher);
    expect((await rows()).filter((r) => r.project_id === 'pad-order').map((r) => r.priority).sort()).toEqual(['high', 'urgent']);
    const many = Array.from({ length: 100 }, () => dep('low'));
    const r = await scanRepo('p', 'o/big', 'tok', github({ 'o/big': { deps: many, secrets: [] } }).fetcher);
    expect(r.status).toBe('unavailable');
    expect(r.reason).toContain('truncated');
  });
});

describe('weekly security scan cron', () => {
  it('files urgent for critical or leaked secret, high for high, nothing for clean/medium, and reports every repo', async () => {
    const { env, rows } = await setup();
    const out = await runSecurityScan(env, MONDAY, github(ALERTS).fetcher);
    expect(out).toMatchObject({ week: '2026-W48', repos: 4, unavailable: ['acme-einvoice'], failed: [] });
    const found = await rows();
    expect(found.map((r) => [r.project_id, r.priority, r.status])).toEqual([['pad-order', 'urgent', 'approved'], ['sea-pms', 'high', 'approved']]);
    expect(found[0]!.description).toContain('1 bí mật lộ');
    expect(found[0]!.description).not.toContain('ghp_');
    const report = JSON.parse(await getSetting(env, REPORT_KEY)) as { repos: Array<{ project: string; status: string }> };
    expect(report.repos.map((r) => `${r.project}:${r.status}`).sort()).toEqual(['acme-einvoice:unavailable', 'pad-order:ok', 'sea-pms:ok', 'spa-membership:ok']);
    expect(await getSetting(env, REPORT_KEY)).not.toContain('SHOULD_NEVER_BE_STORED');
  });
  it('runs once per day, any weekday, and is pausable', async () => {
    const { env, rows } = await setup();
    const gh = github(ALERTS);
    const other = github(ALERTS);
    expect(await runSecurityScan(env, WEDNESDAY, other.fetcher)).toMatchObject({ week: '2026-W48' });
    expect(await runSecurityScan(env, WEDNESDAY + 3_600_000, other.fetcher)).toEqual({ skipped: 'done' });
    expect(await runSecurityScan(env, WEDNESDAY + 86_400_000, other.fetcher)).toMatchObject({ week: '2026-W48' });
    await setSetting(env, WEEK_KEY, '', 'x');
    await setSetting(env, PAUSED_KEY, '1', 'x');
    expect(await runSecurityScan(env, MONDAY, gh.fetcher)).toEqual({ skipped: 'paused' });
    expect(gh.calls).toHaveLength(0);
    await setSetting(env, PAUSED_KEY, '0', 'x');
    await runSecurityScan(env, MONDAY, gh.fetcher);
    const first = (await rows()).length;
    expect(await runSecurityScan(env, MONDAY + 3_600_000, gh.fetcher)).toEqual({ skipped: 'done' });
    expect((await rows()).length).toBe(first);
  });
  it('does not move the week mark when a filing fails, and throws without a token', async () => {
    const { env } = await setup();
    await env.DB.prepare("UPDATE projects SET github = 'o/crit' WHERE id = 'sea-pms'").run();
    const broken = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
    await expect(runSecurityScan(env, MONDAY, broken)).rejects.toThrow('security scan incomplete');
    expect(await getSetting(env, WEEK_KEY)).toBe('');
    const bare = testEnv();
    await expect(runSecurityScan(bare, MONDAY, github(ALERTS).fetcher)).rejects.toThrow('GH_TOKEN');
  });
});
