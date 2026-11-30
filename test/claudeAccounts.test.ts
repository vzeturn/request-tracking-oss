import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { setSetting } from '../src/services/settings';
import { billingDue, ingestClaudeLimits, limitLevel, ownerClaudeAccounts, STALE_MS } from '../src/services/claudeAccounts';
import { AGENT, OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

// RT-0551 (ADR 0090): the owner's Claude account bar. Readings arrive from the machines, billing is set by the owner,
// and nobody else sees the bar or its data.

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const fetchWorker = (env: Env, path: string, init: RequestInit = {}): Promise<Response> =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);

const NOW = Date.parse('2026-11-21T05:00:00Z'); // 12:00 in Vietnam
const reading = (over: Record<string, unknown> = {}) => ({
  account: '1', machine: 'imac', reading_at: '2026-11-21T04:55:00Z',
  five_hour: { used_percentage: 42, resets_at: '2026-11-21T07:30:00Z' },
  seven_day: { used_percentage: 63, resets_at: '2026-11-25T00:00:00Z' },
  ...over,
});
const ingest = (env: Env, body: unknown, token = 'ingest-token') => fetchWorker(env, '/api/ingest/claude-limits', {
  method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
});

type Raw = { exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
function devEnv(over: Partial<Env> = {}): Env {
  const env = testEnv({
    ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com',
    ROUTINE_FIRE_URL: 'https://fire.example/1', ROUTINE_FIRE_TOKEN: 'fire-secret-1', ROUTINE_PLAN: 'max',
    ROUTINE_FIRE_URL_2: 'https://fire.example/2', ROUTINE_FIRE_TOKEN_2: 'fire-secret-2', ROUTINE_PLAN_2: 'pro',
    CLOUD_DISPATCH_TOKEN: 'dispatch-secret-1', CLOUD_DISPATCH_TOKEN_2: 'dispatch-secret-2', ...over,
  });
  raw(env).exec(`INSERT INTO users (email, name, org, role, active, created_at) VALUES
    ('an@acme.example', 'An', 'acme', 'partner', 1, '2026-11-01T00:00:00Z'),
    ('xem@acme.example', 'Xem', 'acme', 'viewer', 1, '2026-11-01T00:00:00Z')`);
  return env;
}
const as = (who: string, init: RequestInit = {}): RequestInit => ({ ...init, headers: { 'X-Dev-User': who, ...(init.headers ?? {}) } });
const patch = (body: unknown, who = 'owner@example.com', origin = 'https://rt.test'): RequestInit =>
  as(who, { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: origin } });

describe('warning levels', () => {
  it('warns from 80 % and is critical from 95 %', () => {
    expect(limitLevel(null)).toBe('ok');
    expect(limitLevel(79.9)).toBe('ok');
    expect(limitLevel(80)).toBe('warning');
    expect(limitLevel(94.9)).toBe('warning');
    expect(limitLevel(95)).toBe('critical');
    expect(limitLevel(130)).toBe('critical');
  });

  it('counts billing days on Vietnam dates: 3 days left warns, 1 day or less is critical', () => {
    // 2026-11-21 in Vietnam.
    expect(billingDue(24, null, NOW)).toEqual({ next_due: '2026-11-24', days_left: 3, level: 'warning' });
    expect(billingDue(25, null, NOW)).toEqual({ next_due: '2026-11-25', days_left: 4, level: 'ok' });
    expect(billingDue(22, null, NOW)).toEqual({ next_due: '2026-11-22', days_left: 1, level: 'critical' });
    expect(billingDue(21, null, NOW)).toEqual({ next_due: '2026-11-21', days_left: 0, level: 'critical' });
    // Already passed this month: next month; a day the month lacks falls on its last day.
    expect(billingDue(5, null, NOW)).toEqual({ next_due: '2026-12-05', days_left: 14, level: 'ok' });
    expect(billingDue(31, null, Date.parse('2027-02-10T05:00:00Z'))).toMatchObject({ next_due: '2027-02-28' });
    // A set date wins while it lies ahead; a date already past (and no day) reads overdue.
    expect(billingDue(5, '2026-11-23', NOW)).toEqual({ next_due: '2026-11-23', days_left: 2, level: 'warning' });
    expect(billingDue(null, '2026-11-20', NOW)).toEqual({ next_due: '2026-11-20', days_left: -1, level: 'critical' });
    expect(billingDue(null, null, NOW)).toBeNull();
  });
});

describe('POST /api/ingest/claude-limits', () => {
  it('needs the ingest bearer', async () => {
    expect((await ingest(testEnv(), reading(), 'wrong')).status).toBe(401);
    expect((await ingest(testEnv(), reading(), 'mcp-token')).status).toBe(401);
  });

  it('stores a reading and refuses one older than the stored one', async () => {
    const env = testEnv();
    const first = await ingest(env, reading());
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ stored: true });
    const older = await ingest(env, reading({ reading_at: '2026-11-21T04:00:00Z', five_hour: { used_percentage: 1, resets_at: null } }));
    expect(await older.json()).toEqual({ stored: false, reason: 'stale' });
    const same = await ingest(env, reading());
    expect(await same.json()).toEqual({ stored: false, reason: 'stale' });
    const view = await ownerClaudeAccounts(ctxOf(env, OWNER), NOW);
    expect(view.accounts[0]).toMatchObject({ account: '1', machine: 'imac', five_hour: { pct: 42 }, seven_day: { pct: 63 } });
  });

  it('rejects an unknown account, numbers out of range and bad dates', async () => {
    const env = testEnv();
    for (const bad of [
      reading({ account: '5' }), reading({ account: 1 }),
      reading({ five_hour: { used_percentage: -1, resets_at: null } }),
      reading({ seven_day: { used_percentage: 'x', resets_at: null } }),
      reading({ seven_day: { used_percentage: 1001, resets_at: null } }),
      reading({ seven_day: null }),
      reading({ reading_at: 'yesterday' }),
      reading({ reading_at: '2026-11-30T00:00:00Z' }), // more than 10 minutes ahead of the hub's clock
      reading({ five_hour: { used_percentage: 10, resets_at: 'soon' } }),
      reading({ machine: 'x'.repeat(81) }),
    ]) {
      await expect(ingestClaudeLimits(env, bad, NOW)).rejects.toMatchObject({ status: 400 });
    }
    // A missing 5-hour window is allowed (the status line may not have one yet); usage above 100 % is kept.
    expect(await ingestClaudeLimits(env, reading({ five_hour: null, seven_day: { used_percentage: 104, resets_at: null } }), NOW)).toEqual({ stored: true });
  });
});

describe('owner account bar API', () => {
  it('merges readings with the hub plan, lane and cooldown, with warnings and no secrets', async () => {
    const env = devEnv();
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    await ingestClaudeLimits(env, reading({
      reading_at: at(-60_000), five_hour: { used_percentage: 42, resets_at: at(3600_000) }, seven_day: { used_percentage: 96, resets_at: at(86400_000) },
    }), now);
    await ingestClaudeLimits(env, reading({
      account: '2', machine: 'mac2', reading_at: at(-STALE_MS - 60_000),
      five_hour: { used_percentage: 85, resets_at: at(3600_000) }, seven_day: { used_percentage: 10, resets_at: null },
    }), now);
    raw(env).exec(`INSERT INTO settings (key, value, updated_at) VALUES ('standby_cooldown_account-2', '${new Date(Date.now() + 3600_000).toISOString()}', '2026-11-21T00:00:00Z')`);
    const response = await fetchWorker(env, '/api/owner/claude-accounts', as('owner@example.com'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const text = await response.text();
    for (const secret of ['fire-secret', 'dispatch-secret', 'ingest-token', 'fire.example']) expect(text).not.toContain(secret);
    const body = JSON.parse(text) as { accounts: Array<Record<string, unknown>> };
    expect(body.accounts.map((a) => a.account)).toEqual(['1', '2']);
    const [one, two] = body.accounts as [Record<string, unknown>, Record<string, unknown>];
    expect(one).toMatchObject({ plan: 'max', configured: true, lane: ['acme'], lane_now: null, cooldown_until: null, stale: false, level: 'critical' });
    expect(one.seven_day).toMatchObject({ pct: 96, level: 'critical' });
    expect(two).toMatchObject({ plan: 'pro', lane: ['sr'], machine: 'mac2', stale: true, level: 'critical' });
    expect(two.five_hour).toMatchObject({ pct: 85, level: 'warning' });
    expect(typeof two.cooldown_until).toBe('string');
  });

  it('shows account 1 even before any reading, and drops a reset window to ok', async () => {
    const env = testEnv();
    expect((await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).accounts).toEqual([
      expect.objectContaining({ account: '1', configured: false, reading_at: null, five_hour: null, seven_day: null, billing: null, level: 'ok' }),
    ]);
    await ingestClaudeLimits(env, reading({ five_hour: { used_percentage: 99, resets_at: '2026-11-21T04:59:00Z' } }), NOW);
    const [one] = (await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).accounts;
    expect(one!.five_hour).toMatchObject({ pct: 99, expired: true, level: 'ok' });
  });

  it('exposes the F5 flag only while orca_f5_enabled is on and its expiry is in the future (RT-1539)', async () => {
    const env = testEnv();
    const flag = async (): Promise<boolean> => (await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).orca_f5;
    expect(await flag()).toBe(false);
    await setSetting(env, 'orca_f5_enabled', '1', '2026-11-28T00:00:00Z');
    expect(await flag()).toBe(false); // no expiry: stays off
    await setSetting(env, 'orca_f5_enabled_until', new Date(NOW + 3600_000).toISOString(), '2026-11-28T00:00:00Z');
    expect(await flag()).toBe(true);
    await setSetting(env, 'orca_f5_enabled_until', new Date(NOW - 1000).toISOString(), '2026-11-28T00:00:01Z');
    expect(await flag()).toBe(false);
    expect((await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).accounts[0]).toHaveProperty('burn');
  });

  it('is closed to partners, viewers, agents and anonymous callers', async () => {
    const env = devEnv();
    await ingestClaudeLimits(env, reading(), NOW);
    expect((await fetchWorker(env, '/api/owner/claude-accounts', as('an@acme.example'))).status).toBe(403);
    expect((await fetchWorker(env, '/api/owner/claude-accounts', as('xem@acme.example'))).status).toBe(403);
    expect((await fetchWorker(env, '/api/owner/claude-accounts/1', patch({ billing_day: 5 }, 'an@acme.example'))).status).toBe(403);
    expect((await fetchWorker(env, '/api/owner/claude-accounts/1', patch({ billing_day: 5 }, 'xem@acme.example'))).status).toBe(403);
    for (const actor of [PARTNER, VIEWER, AGENT]) {
      await expect(ownerClaudeAccounts(ctxOf(env, actor), NOW)).rejects.toMatchObject({ status: 403 });
    }
    // Outside dev: no session cookie is 401, and neither the MCP nor the ingest bearer opens it.
    const prod = testEnv();
    expect((await fetchWorker(prod, '/api/owner/claude-accounts')).status).toBe(401);
    expect((await fetchWorker(prod, '/api/owner/claude-accounts', { headers: { Authorization: 'Bearer mcp-token' } })).status).toBe(401);
    expect((await fetchWorker(prod, '/api/owner/claude-accounts', { headers: { Authorization: 'Bearer ingest-token' } })).status).toBe(401);
  });

  it('lets the owner set the label and billing, and refuses bad input', async () => {
    const env = devEnv();
    const saved = await fetchWorker(env, '/api/owner/claude-accounts/2', patch({ label: 'TK SR', billing_day: 5 }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ account: '2', label: 'TK SR', billing: { day: 5, date: null } });
    const dated = await fetchWorker(env, '/api/owner/claude-accounts/2', patch({ billing_date: '2026-12-05', billing_day: null }));
    expect(await dated.json()).toMatchObject({ label: 'TK SR', billing: { day: null, date: '2026-12-05', next_due: '2026-12-05' } });
    expect((await fetchWorker(env, '/api/owner/claude-accounts/5', patch({ billing_day: 5 }))).status).toBe(404);
    expect((await fetchWorker(env, '/api/owner/claude-accounts/1', patch({ billing_day: 32 }))).status).toBe(400);
    expect((await fetchWorker(env, '/api/owner/claude-accounts/1', patch({ billing_date: '05/12/2026' }))).status).toBe(400);
    expect((await fetchWorker(env, '/api/owner/claude-accounts/1', patch({ label: 'x'.repeat(41) }))).status).toBe(400);
    expect((await fetchWorker(env, '/api/owner/claude-accounts/1', patch({ billing_day: 5 }, 'owner@example.com', 'https://evil.example'))).status).toBe(403);
  });
});

describe('models per account on the bar (RT-0793)', () => {
  it('shows the models an account runs and saves a change from the bar', async () => {
    const env = devEnv({ ROUTINE_FIRE_URL_3: 'https://fire.example/3', ROUTINE_FIRE_TOKEN_3: 'fire-secret-3', CLOUD_DISPATCH_TOKEN_3: 'dispatch-secret-3' });
    const before = (await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).accounts.find((a) => a.account === '3')!;
    expect(before.models.sort()).toEqual(['haiku', 'sonnet']);
    const res = await fetchWorker(env, '/api/owner/claude-accounts/3', patch({ models: ['sonnet', 'opus'], plan: 'max' }));
    expect(res.status).toBe(200);
    const after = (await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).accounts.find((a) => a.account === '3')!;
    expect(after.models.sort()).toEqual(['haiku', 'opus', 'sonnet']);
    expect(after.plan).toBe('max');
    expect((await fetchWorker(env, '/api/owner/claude-accounts/3', patch({ models: ['gpt'] }))).status).toBe(400);
    expect((await fetchWorker(env, '/api/owner/claude-accounts/3', patch({ projects: ['store-pos'], orgs: ['sr'] }))).status).toBe(200);
    const dedicated = (await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).accounts.find((a) => a.account === '3')!;
    expect(dedicated).toMatchObject({ projects: ['store-pos'], lane: ['sr'] });
    expect((await fetchWorker(env, '/api/owner/claude-accounts/3', patch({ projects: [], prefer: ['store-pos'] }))).status).toBe(200);
    const preferring = (await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).accounts.find((a) => a.account === '3')!;
    expect(preferring).toMatchObject({ projects: [], prefer: ['store-pos'] });
  });
});

describe('third account (RT-0659)', () => {
  it('accepts readings for account 3 and shows it on Pro before the hub has its routine', async () => {
    const env = testEnv();
    expect(await ingestClaudeLimits(env, reading({ account: '3', machine: 'cloud-a3' }), NOW)).toEqual({ stored: true });
    const accounts = (await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).accounts;
    expect(accounts.map((a) => a.account)).toEqual(['1', '3']);
    expect(accounts[1]).toMatchObject({ account: '3', plan: 'pro', configured: false, lane: [], machine: 'cloud-a3' });
    // Accounts 1 and 2 keep no plan fallback: unknown until the hub has a routine or a stored plan.
    expect(accounts[0]!.plan).toBeNull();
  });

  it('shows a configured account 3 as Pro, helping every project (2026-11-23)', async () => {
    const env = devEnv({ ROUTINE_FIRE_URL_3: 'https://fire.example/3', ROUTINE_FIRE_TOKEN_3: 'fire-secret-3', CLOUD_DISPATCH_TOKEN_3: 'dispatch-secret-3' });
    const accounts = (await ownerClaudeAccounts(ctxOf(env, OWNER), NOW)).accounts;
    expect(accounts.map((a) => a.account)).toEqual(['1', '2', '3']);
    expect(accounts[2]).toMatchObject({ plan: 'pro', configured: true, lane: [], lane_now: null, projects: [] });
    expect(accounts[0]).toMatchObject({ lane: ['acme'], lane_now: ['acme'] });
  });

  it('lets the table hold accounts 3 and 4 and nothing past them (migrations 0095, 0096)', async () => {
    const env = testEnv();
    raw(env).exec("INSERT INTO claude_accounts (account, updated_at) VALUES ('3', '2026-11-22T00:00:00Z')");
    raw(env).exec("INSERT INTO claude_accounts (account, updated_at) VALUES ('4', '2026-11-22T00:00:00Z')");
    expect(() => raw(env).exec("INSERT INTO claude_accounts (account, updated_at) VALUES ('5', '2026-11-22T00:00:00Z')")).toThrow(/CHECK/);
  });
});
