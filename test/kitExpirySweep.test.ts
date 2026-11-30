import { describe, expect, it } from 'vitest';
import { openKit, setCloudKit } from '../src/services/cloudPass';
import { encUint, type Fetcher } from '../src/services/flyMint';
import { expiryWarnings, kindOf, renewStrategyOf } from '../src/services/kitExpiry';
import { kitExpiryTable, rotateKey, runKitExpiry, setKeyExpiry, sweepKits } from '../src/services/kitExpirySweep';
import { flyExpiryMs, probeGitHub, probeProviderKey, probeSentry } from '../src/services/kitProbes';
import { CLOUD_TOOLS } from '../src/mcp/cloudTools';
import { AGENT, PARTNER, ctxOf, testEnv } from './d1';

// RT-1083 (ADR 0134): the daily kit-expiry sweep, with hand-written Fly and Cloudflare fakes.

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-24T03:00:00.000Z');
const CLOUD = { ...AGENT, id: 'agent:cloud', name: 'AI (cloud)' };
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const str = (s: string) => [0xa0 | s.length, ...Buffer.from(s)];

/** A synthetic Fly permission macaroon; `notAfterMs` adds a ValidityWindow caveat (type 0, [notBefore, notAfter] seconds). */
function macaroon(notAfterMs: number | null): Uint8Array {
  const nonce = [0x93, 0xc4, 8, ...new Array(8).fill(1), 0xc4, 16, ...new Array(16).fill(2), 0xc2];
  const org = [4, 0x92, 0xce, 0x00, 0x1b, 0x47, 0x88, 0x1f];
  const window = notAfterMs === null ? [] : [0, 0x92, ...encUint(1_700_000_000), ...encUint(Math.floor(notAfterMs / 1000))];
  const caveats = [0x92 + (window.length ? 2 : 0), ...window, ...org];
  return Uint8Array.from([0x94, ...nonce, ...str('https://api.fly.io/v1'), ...caveats, 0xc4, 32, ...new Array(32).fill(9)]);
}
const flyHeader = (notAfterMs: number | null) => `FlyV1 fm2_${Buffer.from(macaroon(notAfterMs)).toString('base64')}`;

interface World {
  /** Fly app -> state: 'ok' | 'gone'. */
  apps: Record<string, 'ok' | 'gone'>;
  /** Tokens (prefix of the Authorization value) the providers treat as revoked. */
  revoked: string[];
  cfExpires: string;
  cfDeleted: string[];
  calls: string[];
}

/** A provider that answers nothing readable: every probe is unknown. */
const noProbe: Fetcher = async () => new Response('', { status: 500 });

function world(overrides: Partial<World> = {}): { w: World; fetcher: Fetcher } {
  const w: World = { apps: { 'sea-pms': 'ok' }, revoked: ['Bearer old-'], cfExpires: '', cfDeleted: [], calls: [], ...overrides };
  const fetcher: Fetcher = async (input, init) => {
    const url = String(input);
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
    w.calls.push(`${init?.method ?? 'GET'} ${url.replace(/^https:\/\//, '')}`);
    const dead = w.revoked.some((prefix) => auth.startsWith(prefix));
    if (url.startsWith('https://api.machines.dev/v1/apps/')) {
      const app = decodeURIComponent(url.split('/').pop() ?? '');
      if (dead) return new Response('', { status: 401 });
      return new Response('{}', { status: w.apps[app] === 'ok' ? 200 : 404 });
    }
    if (url === 'https://api.fly.io/graphql') {
      const body = JSON.parse(String(init?.body)) as { query: string; variables?: { name: string } };
      if (dead) return new Response('', { status: 401 });
      if (body.query.includes('viewer')) return Response.json({ data: { viewer: { id: 'u' } } });
      return Response.json({ data: { app: w.apps[body.variables?.name ?? ''] === 'ok' ? { internalNumericId: 4242 } : null } });
    }
    if (url === 'https://api.cloudflare.com/client/v4/user/tokens/verify') {
      if (dead) return new Response('', { status: 401 });
      const fresh = auth === 'Bearer cf-new-value';
      return Response.json({ success: true, result: { id: fresh ? 'tok-new' : 'tok-old', status: 'active', expires_on: fresh ? new Date(NOW + 100 * DAY).toISOString() : w.cfExpires || undefined } });
    }
    if (url.endsWith('/user/tokens/tok-old') && init?.method === 'DELETE') {
      w.cfDeleted.push(auth);
      return Response.json({ success: true, result: { id: 'tok-old' } });
    }
    if (url.endsWith('/user/tokens/tok-old')) return Response.json({ success: true, result: { name: 'kit deploy 2026-08-01', policies: [{ effect: 'allow' }], condition: {} } });
    if (url === 'https://api.cloudflare.com/client/v4/user/tokens' && init?.method === 'POST') {
      return Response.json({ success: true, result: { value: 'cf-new-value' } });
    }
    if (url === 'https://api.github.com/user') {
      if (dead) return new Response('', { status: 401 });
      return new Response('{}', { status: 200, headers: { 'github-authentication-token-expiration': '2026-12-01 10:00:00 UTC' } });
    }
    if (url === 'https://de.sentry.io/api/0/organizations/') return new Response(dead ? '' : '[]', { status: dead ? 401 : 200 });
    return new Response('?', { status: 500 });
  };
  return { w, fetcher };
}

async function seed(kit: Record<string, string>, project = 'pad-order') {
  const env = testEnv({ OPS_VAULT_KEY: KEY } as never);
  const agent = ctxOf(env, CLOUD);
  await setCloudKit(agent, project, kit);
  return { env, agent };
}

describe('GitHub and Sentry probes', () => {
  it('reads GitHub validity and expiry, and tells a revoked token from an unreadable answer', async () => {
    const { fetcher } = world({ revoked: ['Bearer gh-dead'] });
    expect(await probeGitHub('gh-live', fetcher)).toEqual({ status: 'ok', expiresMs: Date.parse('2026-12-01T10:00:00Z') });
    expect(await probeGitHub('gh-dead', fetcher)).toEqual({ status: 'revoked', expiresMs: null });
    const limited: Fetcher = async () => new Response('', { status: 403 });
    expect((await probeGitHub('gh-live', limited)).status).toBe('unknown');
    const down: Fetcher = async () => { throw new Error('offline'); };
    expect((await probeGitHub('gh-live', down)).status).toBe('unknown');
  });
  it('probes Sentry and classifies the kit names', async () => {
    const { fetcher } = world({ revoked: ['Bearer s-dead'] });
    expect((await probeSentry('s-live', fetcher)).status).toBe('ok');
    expect((await probeSentry('s-dead', fetcher)).status).toBe('revoked');
    expect(kindOf('GH_TOKEN')).toBe('github_token');
    expect(kindOf('SENTRY_AUTH_TOKEN')).toBe('sentry_token');
    expect(renewStrategyOf('github_token')).toBe('capability');
  });
});

describe('flyExpiryMs', () => {
  it('reads the notAfter of a ValidityWindow caveat and nothing else', () => {
    const at = NOW + 90 * DAY;
    expect(flyExpiryMs(flyHeader(at))).toBe(Math.floor(at / 1000) * 1000);
    expect(flyExpiryMs(flyHeader(null))).toBeNull();
    expect(flyExpiryMs(flyHeader(Date.parse('2300-01-01')))).toBeNull();
    expect(flyExpiryMs('not-a-fly-token')).toBeNull();
  });
});

describe('kit expiry sweep', () => {
  it('lists every key of every kit with kind, status and last check', async () => {
    const { env } = await seed({ FLY_ORG_TOKEN: flyHeader(NOW + 200 * DAY), FLY_API_TOKEN_SEA_PMS: flyHeader(NOW + 200 * DAY), SENTRY_AUTH_TOKEN: 'x-sentry' });
    await setCloudKit(ctxOf(env, CLOUD), 'site-backup', { CF_ACCESS_CLIENT_ID: 'id', CLOUDFLARE_API_TOKEN: 'cf-token' });
    const { fetcher } = world({ cfExpires: new Date(NOW + 200 * DAY).toISOString(), revoked: [] });
    const report = await sweepKits(env, NOW, { fetcher, vaultDays: {} }, true);
    expect(report.checked).toBe(5);
    const table = await kitExpiryTable(env);
    expect(table.keys.map((k) => `${k.project_id}/${k.name}:${k.kind}:${k.last_status}`).sort()).toEqual([
      'pad-order/FLY_API_TOKEN_SEA_PMS:fly_app:ok', 'pad-order/FLY_ORG_TOKEN:fly_org:ok', 'pad-order/SENTRY_AUTH_TOKEN:sentry_token:ok',
      'site-backup/CF_ACCESS_CLIENT_ID:config:ok', 'site-backup/CLOUDFLARE_API_TOKEN:cloudflare_api:ok',
    ]);
    const fly = table.keys.find((k) => k.name === 'FLY_API_TOKEN_SEA_PMS')!;
    expect(fly.expires_at).toBe(new Date(Math.floor((NOW + 200 * DAY) / 1000) * 1000).toISOString());
    expect(fly.last_checked_at).toBe(new Date(NOW).toISOString());
    expect(JSON.stringify(table)).not.toContain('cf-token');
  });

  it('renews a revoked Fly app token from the org token, proves it, and stores it in the kit', async () => {
    const org = flyHeader(NOW + 120 * DAY);
    const { env } = await seed({ FLY_ORG_TOKEN: org, FLY_API_TOKEN_SEA_PMS: 'old-revoked-token' });
    const { fetcher, w } = world();
    const report = await sweepKits(env, NOW, { fetcher, vaultDays: {} }, true);
    expect(report.renewed).toEqual(['pad-order/FLY_API_TOKEN_SEA_PMS']);
    const kit = await openKit(env, 'pad-order');
    expect(kit.FLY_API_TOKEN_SEA_PMS).not.toBe('old-revoked-token');
    expect(kit.FLY_API_TOKEN_SEA_PMS.startsWith('FlyV1 fm2_')).toBe(true);
    // the new token was tried against the app before it was stored
    expect(w.calls.filter((c) => c.includes('machines.dev/v1/apps/sea-pms')).length).toBe(2);
    const row = (await kitExpiryTable(env)).keys.find((k) => k.name === 'FLY_API_TOKEN_SEA_PMS')!;
    expect(row.last_status).toBe('ok');
    expect(row.expires_at).not.toBe('');
  });

  it('refuses a renewal that would not last 90 days and files a request instead', async () => {
    const { env } = await seed({ FLY_ORG_TOKEN: flyHeader(NOW + 20 * DAY), FLY_API_TOKEN_SEA_PMS: 'old-revoked-token' });
    const { fetcher } = world();
    const report = await sweepKits(env, NOW, { fetcher, vaultDays: {} }, true);
    expect(report.renewed).toEqual([]);
    expect(report.alerted.map((a) => a.key)).toContain('pad-order/FLY_API_TOKEN_SEA_PMS');
    expect((await openKit(env, 'pad-order')).FLY_API_TOKEN_SEA_PMS).toBe('old-revoked-token');
  });

  it('removes the token of an app that no longer exists and its ledger row', async () => {
    const { env } = await seed({ FLY_ORG_TOKEN: flyHeader(NOW + 200 * DAY), FLY_API_TOKEN_SEA_PMS_DEMO: 'tok-demo' });
    const { fetcher } = world({ apps: {}, revoked: [] });
    const first = await sweepKits(env, NOW, { fetcher, vaultDays: {} }, true);
    expect(first.removed).toEqual([]); // one 404 may be a wrong guess: seen twice before it goes
    expect(Object.keys(await openKit(env, 'pad-order')).sort()).toEqual(['FLY_API_TOKEN_SEA_PMS_DEMO', 'FLY_ORG_TOKEN']);
    const report = await sweepKits(env, NOW + DAY, { fetcher, vaultDays: {} }, true);
    expect(report.removed).toEqual(['pad-order/FLY_API_TOKEN_SEA_PMS_DEMO']);
    expect(Object.keys(await openKit(env, 'pad-order'))).toEqual(['FLY_ORG_TOKEN']);
    expect((await kitExpiryTable(env)).keys.map((k) => k.name)).toEqual(['FLY_ORG_TOKEN']);
  });

  it('keeps the last key of a kit when every app in it is gone', async () => {
    const { env } = await seed({ FLY_API_TOKEN_GONE_A: 'tok-a', FLY_API_TOKEN_GONE_B: 'tok-b', FLY_ORG_TOKEN: flyHeader(NOW + 200 * DAY) });
    const { fetcher } = world({ apps: {}, revoked: [] });
    await sweepKits(env, NOW, { fetcher, vaultDays: {} }, true);
    const report = await sweepKits(env, NOW + DAY, { fetcher, vaultDays: {} }, true);
    expect(report.removed).toHaveLength(2);
    expect(Object.keys(await openKit(env, 'pad-order'))).toEqual(['FLY_ORG_TOKEN']);
  });

  it('keeps a token whose app the org token still knows (the app name was only a guess)', async () => {
    const { env } = await seed({ FLY_API_TOKEN_SHOP: 'tok-shop', FLY_ORG_TOKEN: flyHeader(NOW + 200 * DAY) });
    const { fetcher } = world({ apps: { shop: 'gone' }, revoked: [] });
    const known: Fetcher = async (input, init) => {
      const body = String(init?.body ?? '');
      return String(input) === 'https://api.fly.io/graphql' && body.includes('internalNumericId') ? Response.json({ data: { app: { internalNumericId: 7 } } }) : fetcher(input, init);
    };
    await sweepKits(env, NOW, { fetcher: known, vaultDays: {} }, true);
    const report = await sweepKits(env, NOW + DAY, { fetcher: known, vaultDays: {} }, true);
    expect(report.removed).toEqual([]);
    expect(Object.keys(await openKit(env, 'pad-order')).sort()).toEqual(['FLY_API_TOKEN_SHOP', 'FLY_ORG_TOKEN']);
  });

  it('reads a bare FLY_API_TOKEN from its macaroon only, no provider call, no false revoked', async () => {
    const { env } = await seed({ FLY_API_TOKEN: flyHeader(NOW + 200 * DAY) });
    const { fetcher, w } = world();
    await sweepKits(env, NOW, { fetcher, vaultDays: {} }, true);
    expect(w.calls).toEqual([]);
    expect((await kitExpiryTable(env)).keys[0]).toMatchObject({ last_status: 'ok', renew_strategy: 'capability' });
  });

  it('rolls a Cloudflare token expiring in 10 days: new one proven and stored, old one revoked last', async () => {
    const { env } = await seed({ CLOUDFLARE_API_TOKEN: 'cf-old-value' });
    const { fetcher, w } = world({ revoked: [], cfExpires: new Date(NOW + 10 * DAY).toISOString() });
    const report = await sweepKits(env, NOW, { fetcher, vaultDays: {} }, true);
    expect(report.renewed).toEqual(['pad-order/CLOUDFLARE_API_TOKEN']);
    expect((await openKit(env, 'pad-order')).CLOUDFLARE_API_TOKEN).toBe('cf-new-value');
    expect(w.cfDeleted).toEqual(['Bearer cf-old-value']);
    const row = (await kitExpiryTable(env)).keys[0]!;
    expect(row.last_status).toBe('ok');
    expect(Date.parse(row.expires_at) - NOW).toBeGreaterThanOrEqual(90 * DAY);
  });

  it('rotates one healthy Cloudflare token on demand, proven before stored, and refuses kinds it cannot roll', async () => {
    const { env } = await seed({ CLOUDFLARE_API_TOKEN: 'cf-old-value', DISCORD_BOT_TOKEN: 'd-live' });
    const { fetcher } = world({ revoked: [], cfExpires: new Date(NOW + 200 * DAY).toISOString() });
    const done = await rotateKey(env, 'pad-order', 'CLOUDFLARE_API_TOKEN', NOW, { fetcher });
    expect(done.rotated).toBe(true);
    expect(JSON.stringify(done)).not.toContain('cf-new-value');
    expect((await openKit(env, 'pad-order')).CLOUDFLARE_API_TOKEN).toBe('cf-new-value');
    expect((await rotateKey(env, 'pad-order', 'DISCORD_BOT_TOKEN', NOW, { fetcher })).rotated).toBe(false);
    expect((await rotateKey(env, 'pad-order', 'CLOUDFLARE_API_TOKEN_NOPE', NOW, { fetcher })).note).toContain('không có trong kit');
  });

  it('probes provider keys and records config and own secrets as known, not unknown', async () => {
    const seen: string[] = [];
    const fetcher: Fetcher = async (input, init) => {
      seen.push(`${String(input)} ${String((init?.headers as Record<string, string>).Authorization ?? '')}`);
      return new Response('{}', { status: String((init?.headers as Record<string, string>).Authorization).includes('dead') ? 401 : 200 });
    };
    expect((await probeProviderKey('DISCORD_BOT_TOKEN', 'd-live', fetcher)).status).toBe('ok');
    expect((await probeProviderKey('DISCORD_BOT_TOKEN', 'dead', fetcher)).status).toBe('revoked');
    expect(seen[0]).toContain('discord.com/api/v10/users/@me Bot d-live');
    expect((await probeProviderKey('ANTHROPIC_API_KEY_EVAL', 'k', async () => new Response('', { status: 429 }))).status).toBe('unknown');
    const { env } = await seed({ SENTRY_DSN_X: 'https://k@o.ingest.sentry.io/1', JWT_SECRET: 'jwt' });
    await sweepKits(env, NOW, { fetcher: noProbe, vaultDays: {} }, true);
    const counts = (await kitExpiryTable(env)).counts;
    expect(counts.unknown ?? 0).toBe(0);
    expect(counts.static).toBeGreaterThanOrEqual(1);
  });

  it('keeps the old Cloudflare token when the replacement cannot be made', async () => {
    const { env } = await seed({ CLOUDFLARE_API_TOKEN: 'cf-old-value' });
    const { fetcher, w } = world({ revoked: [], cfExpires: new Date(NOW + 10 * DAY).toISOString() });
    const failing: Fetcher = async (input, init) => (String(input).endsWith('/user/tokens') && init?.method === 'POST' ? new Response('', { status: 403 }) : fetcher(input, init));
    const report = await sweepKits(env, NOW, { fetcher: failing, vaultDays: {} }, true);
    expect(report.renewed).toEqual([]);
    expect(report.alerted).toHaveLength(1);
    expect(w.cfDeleted).toEqual([]);
    expect((await openKit(env, 'pad-order')).CLOUDFLARE_API_TOKEN).toBe('cf-old-value');
  });

  it('files one request for a third-party key expiring within 30 days (held for the owner), and not a second while it is open', async () => {
    const { env } = await seed({ SENTRY_AUTH_TOKEN: 'sentry-value' });
    await setKeyExpiry(env, 'pad-order', 'SENTRY_AUTH_TOKEN', new Date(NOW + 10 * DAY).toISOString(), NOW);
    const first = await sweepKits(env, NOW, { fetcher: noProbe, vaultDays: {} }, true);
    expect(first.alerted).toHaveLength(1);
    const id = first.alerted[0]!.request!;
    const row = await env.DB.prepare('SELECT title, project_id, description FROM requests WHERE id = ?').bind(id).first<{ title: string; project_id: string; description: string }>();
    expect(row?.project_id).toBe('pad-order');
    expect(row?.title).toContain('SENTRY_AUTH_TOKEN');
    expect(row?.title).toContain('Cần chủ dự án cấp khoá mới');
    expect(row?.description).toContain('hub không tự xoay được');
    expect(row?.description).not.toContain('sentry-value');
    const second = await sweepKits(env, NOW + DAY, { fetcher: noProbe, vaultDays: {} }, true);
    expect(second.alerted).toEqual([{ key: 'pad-order/SENTRY_AUTH_TOKEN', request: null }]);
    expect(await expiryWarnings(env, 'pad-order')).toEqual(['SENTRY_AUTH_TOKEN: expiring (2026-12-04)']);
  });

  it('leaves a third-party key valid for 60 days alone', async () => {
    const { env } = await seed({ SENTRY_AUTH_TOKEN: 'sentry-value' });
    await setKeyExpiry(env, 'pad-order', 'SENTRY_AUTH_TOKEN', new Date(NOW + 60 * DAY).toISOString(), NOW);
    const report = await sweepKits(env, NOW, { fetcher: noProbe, vaultDays: {} }, true);
    expect(report.alerted).toEqual([]);
  });

  it('asks for a Vault secret id the rotation did not renew in time, and warns a session pulling the kit', async () => {
    const { env } = await seed({ VAULT_HUB_AI_SECRET_ID: 'sid', VAULT_HUB_AI_ROLE_ID: 'rid' });
    const report = await sweepKits(env, NOW, { vaultDays: { VAULT_HUB_AI_SECRET_ID: 5 } }, true);
    expect(report.alerted.map((a) => a.key)).toEqual(['pad-order/VAULT_HUB_AI_SECRET_ID']);
    const table = await kitExpiryTable(env);
    expect(table.keys.find((k) => k.name === 'VAULT_HUB_AI_ROLE_ID')?.last_status).toBe('ok');
    expect(await expiryWarnings(env, 'pad-order')).toEqual([expect.stringMatching(/^VAULT_HUB_AI_SECRET_ID: expiring \(2026-11-29\)$/)]);
  });

  it('runs once per Vietnam day from the cron entry and drops ledger rows of names that left the kit', async () => {
    const { env, agent } = await seed({ SENTRY_AUTH_TOKEN: 'a', SENTRY_DSN: 'b' });
    expect((await runKitExpiry(env, NOW, { fetcher: noProbe, vaultDays: {} })).checked).toBe(2);
    expect((await runKitExpiry(env, NOW + 3_600_000, { fetcher: noProbe, vaultDays: {} })).skipped).toBe('not_due');
    await setCloudKit(agent, 'pad-order', {}, NOW, true, ['SENTRY_DSN']);
    expect((await runKitExpiry(env, NOW + DAY, { fetcher: noProbe, vaultDays: {} })).checked).toBe(1);
    expect((await kitExpiryTable(env)).keys.map((k) => k.name)).toEqual(['SENTRY_AUTH_TOKEN']);
  });

  it('a probe that cannot reach the provider reads unknown, not revoked, and renews nothing', async () => {
    const { env } = await seed({ FLY_ORG_TOKEN: flyHeader(NOW + 200 * DAY), FLY_API_TOKEN_SEA_PMS: 'old-token' });
    const down: Fetcher = async () => { throw new Error('network down'); };
    const report = await sweepKits(env, NOW, { fetcher: down, vaultDays: {} }, true);
    expect(report.renewed).toEqual([]);
    expect((await kitExpiryTable(env)).counts).toEqual({ unknown: 2 });
  });
});

describe('kit_expiry_status tool and kit pull warning', () => {
  const tool = CLOUD_TOOLS.find((t) => t.name === 'kit_expiry_status')!;

  it('shows the table to the cloud, refuses a partner, and records a hand-set expiry', async () => {
    const { env, agent } = await seed({ SENTRY_AUTH_TOKEN: 'sentry-value' });
    await expect(tool.run(ctxOf(env, PARTNER), {})).rejects.toThrow(/Only the owner/);
    const set = { project: 'pad-order', name: 'SENTRY_AUTH_TOKEN', expires_at: '2026-12-01' };
    const answer = await tool.run(agent, { set_expiry: set, project: 'pad-order' }) as Awaited<ReturnType<typeof kitExpiryTable>>;
    expect(answer.keys).toHaveLength(1);
    expect(answer.keys[0]).toMatchObject({ name: 'SENTRY_AUTH_TOKEN', expires_at: '2026-12-01T00:00:00.000Z' });
    expect(answer.policy).toEqual({ renew_before_days: 30, min_valid_days: 90, alert_before_days: 30 });
    await expect(tool.run(agent, { set_expiry: { ...set, expires_at: 'soon' } })).rejects.toThrow(/valid expires_at/);
  });

  it('names the expiring keys of a kit for the warning cloud_secrets carries', async () => {
    const { env } = await seed({ SENTRY_AUTH_TOKEN: 'sentry-value', GH_TOKEN: 'gh' });
    expect(await expiryWarnings(env, 'pad-order')).toEqual([]);
    await setKeyExpiry(env, 'pad-order', 'SENTRY_AUTH_TOKEN', new Date(NOW + 5 * DAY).toISOString());
    await sweepKits(env, NOW, { fetcher: noProbe, vaultDays: {} }, true);
    expect(await expiryWarnings(env, 'pad-order')).toEqual([expect.stringMatching(/^SENTRY_AUTH_TOKEN: expiring/)]);
    expect(await expiryWarnings(env, 'site-backup')).toEqual([]);
  });
});
