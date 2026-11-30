import type { Env } from '../env';
import { getSetting } from './settings';

/**
 * Kit key expiry (RT-1083, ADR 0134). Every key of every project kit gets a row in `kit_key_meta` (names only): its kind,
 * expiry, last probe and how it is renewed. This module holds the pure parts: which kind a name is, the tunable policy
 * (a `settings` row, no deploy to change it) and what the daily sweep must do with one key. The sweep, the probes and
 * the renewals (Fly via flyMint, Cloudflare roll, Vault via vaultRotation) build on these decisions.
 */

export type KeyKind = 'fly_app' | 'fly_org' | 'cloudflare_api' | 'cf_access_service' | 'github_token' | 'sentry_token' | 'aws_key' | 'vault' | 'kit_key' | 'provider_key' | 'third_party' | 'config' | 'unknown';
/** `static` = a secret with no provider expiry and no probe (own passwords, signing keys): known, never expires by itself. */
export type KeyStatus = 'ok' | 'expiring' | 'revoked' | 'app_gone' | 'static' | 'unknown';
export type RenewStrategy = 'hub_fly_mint' | 'cloudflare_roll' | 'vault_rotation' | 'imac_fly' | 'capability' | 'none';
export type KeyAction = 'none' | 'renew' | 'alert' | 'remove';

export interface ExpiryPolicy {
  /** A renewable key expiring within this many days is renewed. */
  renew_before_days: number;
  /** A renewed key must stay valid at least this many days. */
  min_valid_days: number;
  /** A key the hub cannot renew is reported (request_capability) this many days before it expires. */
  alert_before_days: number;
}

export const POLICY_KEY = 'kit_expiry_policy';
export const DEFAULT_POLICY: ExpiryPolicy = { renew_before_days: 30, min_valid_days: 90, alert_before_days: 30 };
const DAY_MS = 86_400_000;

/** Keys a provider can verify with one read-only call (see probeProviderKey). */
export const PROVIDER_KEY = /^(DISCORD_BOT_TOKEN|ANTHROPIC_API_KEY(_[A-Z0-9_]+)?|POSTHOG_PERSONAL_API_KEY(_[A-Z0-9_]+)?|STRIPE_SECRET_KEY)$/;
/** Tails of names that are identifiers or notes, never a credential. */
const HARMLESS_TAIL = /(_HOWTO|_NOTE|_PATH|_LAYOUT|_FORMAT|_FINGERPRINT|_ID|_IDS|_EMAIL|_REGION|_TAG|_APP|_DATABASES)$/;
/** Anything that can carry a credential, wherever the word sits (a URL with a password counts). */
const SECRET_ANY = /(PASSWORD|PASSPHRASE|_PASS|_PW|_PIN|SECRET|_KEK|PRIVKEY|_SEED|_TOKEN|_API_KEY|_KEY(_|$)|CREDENTIAL|SERVICE_ACCOUNT|REDIS|POSTGRES|MONGO|MYSQL|AMQP|BROKER|_DSN|COOKIE|_PEM|WEBHOOK|HOOK_URL|DATABASE_URL|DB_URL|PGSTAT|CONNECTIONSTRING|RECOVERY_CODES|_JSON$|_B64|_AUTH$|ACCESSKEYID|SECRETACCESSKEY|ENCRYPTIONKEY|OPERATORKEYS|TRUSTEDKEYS)/;
/** Plain addresses and names that carry no credential once SECRET_ANY has not matched; a bare `_URL` is NOT here (connection URLs hold passwords), only named public-address shapes. */
const PLAIN_CONFIG = /(_BASE_URL|_PUBLIC_URL|_API_URL|_HUB_URL|_MCP_URL|_WEB_URL|_TUNNEL_URL|^WIFIHUB_URL|^SENTRY_URL|_HOST|_USER|_LOGIN|_ORG|_AT|_CIDRS|_OVERRIDE|_ADDR|_NAME|_PROJECT)$/;

/** The kind of a kit name; the value is never looked at. */
export function kindOf(name: string): KeyKind {
  if (name === 'FLY_ORG_TOKEN' || /^FLY_ORG_TOKEN_[A-Z0-9_]+$/.test(name)) return 'fly_org';
  if (name === 'FLY_API_TOKEN' || /^FLY_API_TOKEN_[A-Z0-9_]+$/.test(name)) return 'fly_app';
  if (/^CLOUDFLARE_API_TOKEN(_[A-Z0-9_]+)?$/.test(name) || /^CF_API_TOKEN(_[A-Z0-9_]+)?$/.test(name)) return 'cloudflare_api';
  if (/CF_ACCESS_CLIENT_SECRET/.test(name)) return 'cf_access_service';
  if (name === 'GH_TOKEN' || name === 'GITHUB_TOKEN' || /^GH_TOKEN_[A-Z0-9_]+$/.test(name)) return 'github_token';
  if (name === 'SENTRY_AUTH_TOKEN' || /^SENTRY_AUTH_TOKEN_[A-Z0-9_]+$/.test(name)) return 'sentry_token';
  if (/^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)(_[A-Z0-9_]+)?$/.test(name)) return 'aws_key';
  if (/^VAULT_/.test(name)) return 'vault';
  if (/^RT_KIT_KEY(_[A-Z0-9_]+)?$/.test(name)) return 'kit_key';
  if (PROVIDER_KEY.test(name)) return 'provider_key';
  if (HARMLESS_TAIL.test(name) || /^SENTRY_DSN(_|$)/.test(name)) return 'config';
  if (SECRET_ANY.test(name)) return 'third_party';
  if (PLAIN_CONFIG.test(name)) return 'config';
  return 'third_party'; // an unrecognised name is treated as a secret, never waved through as config
}

/** How a key of `kind` is renewed; a Fly app token of a personal-org app is the iMac's job. */
export function renewStrategyOf(kind: KeyKind, flyApp: string | null = null): RenewStrategy {
  switch (kind) {
    case 'fly_app':
      if (flyApp === null) return 'capability';
      return 'hub_fly_mint';
    case 'fly_org': return 'capability';
    case 'cloudflare_api': return 'cloudflare_roll';
    case 'vault': return 'vault_rotation';
    case 'third_party':
    case 'github_token':
    case 'sentry_token':
    case 'aws_key': return 'capability';
    default: return 'none';
  }
}

/** The live policy: the settings row (JSON, any subset of fields) over the defaults; a bad value keeps the default. */
export function parsePolicy(raw: string): ExpiryPolicy {
  if (!raw.trim()) return { ...DEFAULT_POLICY };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'kit_expiry_policy_invalid', error: error instanceof Error ? error.name : 'unknown' }));
    return { ...DEFAULT_POLICY };
  }
  const out = { ...DEFAULT_POLICY };
  if (parsed && typeof parsed === 'object') {
    for (const key of Object.keys(DEFAULT_POLICY) as Array<keyof ExpiryPolicy>) {
      const value = Number((parsed as Record<string, unknown>)[key]);
      if (Number.isFinite(value) && value > 0 && value <= 3650) out[key] = Math.floor(value);
    }
  }
  return out;
}

export async function loadPolicy(env: Env): Promise<ExpiryPolicy> {
  return parsePolicy(await getSetting(env, POLICY_KEY));
}

/** What one probe saw: the status, and the expiry when known (ms, null = unknown or never). */
export interface ProbeResult { status: KeyStatus; expiresMs: number | null }

/** The status a probe result means under `policy`: an ok key expiring within renew_before_days is 'expiring'. */
export function statusOf(probe: ProbeResult, policy: ExpiryPolicy, now: number): KeyStatus {
  if (probe.status !== 'ok' || probe.expiresMs === null) return probe.status;
  return probe.expiresMs - now < policy.renew_before_days * DAY_MS ? 'expiring' : 'ok';
}

/**
 * What the sweep does with one key: remove a token of an app that no longer exists; renew a key the hub can renew that is
 * revoked or expiring; report (request_capability) a key nobody here renews when it fails or expires within
 * alert_before_days; else nothing. A key whose renewal belongs to the iMac or Vault rotation is left to them.
 */
export function decide(kind: KeyKind, strategy: RenewStrategy, probe: ProbeResult, policy: ExpiryPolicy, now: number): KeyAction {
  const status = statusOf(probe, policy, now);
  if (status === 'app_gone') return kind === 'fly_app' ? 'remove' : 'alert';
  if (strategy === 'hub_fly_mint' || strategy === 'cloudflare_roll') {
    return status === 'revoked' || status === 'expiring' ? 'renew' : 'none';
  }
  // The iMac and the Vault rotation renew these themselves; the hub only steps in when they did not in time.
  if (status === 'revoked') return 'alert';
  if (probe.expiresMs !== null && probe.expiresMs - now <= policy.alert_before_days * DAY_MS) return 'alert';
  return 'none';
}

/** A renewed key is accepted only when it stays valid min_valid_days (null expiry = never expires). */
export function longEnough(expiresMs: number | null, policy: ExpiryPolicy, now: number): boolean {
  return expiresMs === null || expiresMs - now >= policy.min_valid_days * DAY_MS;
}

/** Keys of `project` that are revoked, gone or expiring, for a session pulling the kit (names only). */
export async function expiryWarnings(env: Env, project: string): Promise<string[]> {
  try {
    const { results } = await env.DB.prepare(
      "SELECT name, last_status, expires_at FROM kit_key_meta WHERE project_id = ? AND last_status IN ('revoked','app_gone','expiring') ORDER BY name",
    ).bind(project).all<{ name: string; last_status: string; expires_at: string }>();
    return results.map((r) => `${r.name}: ${r.last_status}${r.expires_at ? ` (${r.expires_at.slice(0, 10)})` : ''}`);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'kit_expiry_warnings_failed', project, error: error instanceof Error ? error.name : 'Error' }));
    return [];
  }
}

