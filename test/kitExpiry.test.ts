import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, decide, kindOf, longEnough, parsePolicy, renewStrategyOf, statusOf } from '../src/services/kitExpiry';

const NOW = Date.parse('2026-11-24T00:00:00Z');
const DAY = 86_400_000;

describe('kitExpiry (RT-1083)', () => {
  it('names the kind of a kit name without its value', () => {
    expect(kindOf('FLY_ORG_TOKEN')).toBe('fly_org');
    expect(kindOf('FLY_API_TOKEN_SEA_PMS')).toBe('fly_app');
    expect(kindOf('FLY_API_TOKEN')).toBe('fly_app');
    expect(kindOf('CLOUDFLARE_API_TOKEN')).toBe('cloudflare_api');
    expect(kindOf('OPS_SPA_CF_ACCESS_CLIENT_SECRET')).toBe('cf_access_service');
    expect(kindOf('VAULT_HUB_AI_SECRET_ID')).toBe('vault');
    expect(kindOf('RT_KIT_KEY')).toBe('kit_key');
    expect(kindOf('MISA_API_KEY')).toBe('third_party');
    expect(kindOf('SECRETS_BUNDLE_TGZ_B64')).toBe('third_party');
    expect(kindOf('SENTRY_DSN_SEA_PMS')).toBe('config');
    expect(kindOf('OPS_STORE_POS_CF_ACCESS_CLIENT_ID')).toBe('config');
    expect(kindOf('CF_ACCESS_TEST_CLIENT_SECRET_PAD_ORDER')).toBe('third_party');
    expect(kindOf('DISCORD_BOT_TOKEN')).toBe('provider_key');
    expect(kindOf('DEMO_ADMIN_PASSWORD')).toBe('third_party');
    expect(kindOf('HUB__R2__SECRETACCESSKEY')).toBe('third_party');
    for (const plain of ['SOME_BASE_URL', 'PDA_MCP_URL', 'AGENT_HUB_URL', 'WIFIHUB_URL', 'SENTRY_URL', 'DOCKER_TUNNEL_URL', 'SENTRY_DSN']) expect(kindOf(plain), plain).toBe('config');
    for (const secret of ['DATABASE_URL', 'BACKUP_DATABASE_URL', 'STAGING_DB_URL', 'PADORDER_STAGING_PGSTAT_RO_URL', 'SLACK_WEBHOOK_URL', 'RT_ALERT_HOOK_URL', 'JWT_SECRET_AT', 'ADMIN_PASSWORD_USER', 'R2_SECRET_KEY_ORG', 'SMTP_PASS', 'DB_PASSPHRASE', 'GOOGLE_CREDENTIALS', 'RT_COOKIE', 'TLS_CERT_PEM', 'MIGRATOR', 'REDIS_URL', 'PG_URL', 'AMQP_URL', 'BROKER_URL', 'PG_DSN', 'POSTGRES_DSN', 'GOOGLE_SERVICE_ACCOUNT', 'ROUTINE_FIRE_URL']) {
      expect(kindOf(secret), secret).toBe('third_party');
    }
  });

  it('renews every Fly app token from the hub, personal-org apps included (RT-1304)', () => {
    expect(renewStrategyOf('fly_app', 'sea-pms')).toBe('hub_fly_mint');
    expect(renewStrategyOf('fly_app', 'sea-hl-hub')).toBe('hub_fly_mint');
    expect(renewStrategyOf('fly_org')).toBe('capability');
    expect(renewStrategyOf('cloudflare_api')).toBe('cloudflare_roll');
    expect(renewStrategyOf('third_party')).toBe('capability');
  });

  it('reads the policy from settings over the defaults and ignores bad values', () => {
    expect(parsePolicy('')).toEqual(DEFAULT_POLICY);
    expect(parsePolicy('not json')).toEqual(DEFAULT_POLICY);
    expect(parsePolicy('{"renew_before_days": 45, "alert_before_days": -1}')).toEqual({ ...DEFAULT_POLICY, renew_before_days: 45 });
  });

  it('marks an ok key expiring within renew_before_days as expiring', () => {
    expect(statusOf({ status: 'ok', expiresMs: NOW + 29 * DAY }, DEFAULT_POLICY, NOW)).toBe('expiring');
    expect(statusOf({ status: 'ok', expiresMs: NOW + 31 * DAY }, DEFAULT_POLICY, NOW)).toBe('ok');
    expect(statusOf({ status: 'ok', expiresMs: null }, DEFAULT_POLICY, NOW)).toBe('ok');
  });

  it('renews revoked or expiring Fly and Cloudflare keys the hub can renew', () => {
    expect(decide('fly_app', 'hub_fly_mint', { status: 'revoked', expiresMs: null }, DEFAULT_POLICY, NOW)).toBe('renew');
    expect(decide('cloudflare_api', 'cloudflare_roll', { status: 'ok', expiresMs: NOW + 10 * DAY }, DEFAULT_POLICY, NOW)).toBe('renew');
    expect(decide('fly_app', 'hub_fly_mint', { status: 'ok', expiresMs: NOW + 200 * DAY }, DEFAULT_POLICY, NOW)).toBe('none');
  });

  it('removes a token of an app that no longer exists', () => {
    expect(decide('fly_app', 'hub_fly_mint', { status: 'app_gone', expiresMs: null }, DEFAULT_POLICY, NOW)).toBe('remove');
  });

  it('reports a key nobody here renews only when it fails or is within alert_before_days', () => {
    expect(decide('third_party', 'capability', { status: 'ok', expiresMs: NOW + 14 * DAY }, DEFAULT_POLICY, NOW)).toBe('alert');
    expect(decide('third_party', 'capability', { status: 'ok', expiresMs: NOW + 31 * DAY }, DEFAULT_POLICY, NOW)).toBe('none');
    expect(decide('unknown', 'none', { status: 'revoked', expiresMs: null }, DEFAULT_POLICY, NOW)).toBe('alert');
    expect(decide('unknown', 'none', { status: 'unknown', expiresMs: null }, DEFAULT_POLICY, NOW)).toBe('none');
  });

  it('leaves iMac and Vault renewals to their own jobs', () => {
    expect(decide('fly_org', 'imac_fly', { status: 'revoked', expiresMs: null }, DEFAULT_POLICY, NOW)).toBe('alert');
    expect(decide('vault', 'vault_rotation', { status: 'ok', expiresMs: NOW + DAY }, DEFAULT_POLICY, NOW)).toBe('alert');
    expect(decide('vault', 'vault_rotation', { status: 'ok', expiresMs: NOW + 40 * DAY }, DEFAULT_POLICY, NOW)).toBe('none');
  });

  it('accepts a renewed key only when it stays valid min_valid_days', () => {
    expect(longEnough(NOW + 90 * DAY, DEFAULT_POLICY, NOW)).toBe(true);
    expect(longEnough(NOW + 89 * DAY, DEFAULT_POLICY, NOW)).toBe(false);
    expect(longEnough(null, DEFAULT_POLICY, NOW)).toBe(true);
  });
});
