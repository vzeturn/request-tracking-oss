import type { Env } from '../env';
import { AppError } from '../env';
import { httpAccessReader, readerConfigured, type AccessReader, type CfApp, type CfMfa, type CfOrganization } from './accessPeople';

/**
 * The Cloudflare Access settings the acceptance check needs (RT-0455, ADR 0050): MFA methods and session lengths of the
 * organisation and of each console app. Whitelisted fields only; policies, ids, e-mail lists and tokens never leave here.
 */

export interface MfaView { allowed_authenticators: string[] | null; mfa_disabled_for_users: boolean | null; session_duration: string | null }
export interface OrganizationView { auth_domain: string | null; session_duration: string | null; mfa: MfaView }
export interface AppView { name: string; domain: string; session_duration: string | null; mfa: MfaView | null }
export interface AccessConfig {
  organization: OrganizationView | { unavailable: string };
  apps: AppView[];
}

const strOrNull = (value: unknown): string | null => (typeof value === 'string' ? value.slice(0, 200) : null);

function mfaOf(raw: CfMfa | undefined): MfaView {
  const methods = raw?.allowed_authenticators;
  return {
    allowed_authenticators: Array.isArray(methods) ? methods.filter((m): m is string => typeof m === 'string').slice(0, 20) : null,
    mfa_disabled_for_users: typeof raw?.mfa_disabled_for_users === 'boolean' ? raw.mfa_disabled_for_users : null,
    session_duration: strOrNull(raw?.session_duration),
  };
}

export const organizationView = (raw: CfOrganization): OrganizationView =>
  ({ auth_domain: strOrNull(raw.auth_domain), session_duration: strOrNull(raw.session_duration), mfa: mfaOf(raw.mfa_config) });

export const appView = (app: CfApp): AppView =>
  ({ name: String(app.name ?? '').slice(0, 200), domain: strOrNull(app.domain) ?? '', session_duration: strOrNull(app.session_duration), mfa: app.mfa_config ? mfaOf(app.mfa_config) : null });

const hostMatches = (app: CfApp, host: string): boolean => {
  const hosts = [app.domain, ...(app.destinations ?? []).map((d) => d.uri)].map((v) => (v ?? '').split('/')[0]!.toLowerCase());
  return hosts.includes(host);
};

/** Apps always; the organisation when the token may read it, else a short reason (the failure is logged, not hidden). */
export async function readAccessConfig(env: Env, host: string, reader: AccessReader = httpAccessReader): Promise<AccessConfig | null> {
  if (!readerConfigured(env)) return null;
  const apps = await reader.apps(env);
  let organization: AccessConfig['organization'];
  try {
    organization = organizationView(await (reader.organization ?? httpAccessReader.organization!)(env));
  } catch (error) {
    const status = error instanceof AppError ? error.fields?.upstream_status : undefined;
    console.error(JSON.stringify({ event: 'access_config_org_failed', status, error: error instanceof Error ? error.message : String(error) }));
    organization = { unavailable: status === '401' || status === '403' ? 'token lacks Access: Organizations Read' : 'organisation settings could not be read' };
  }
  const picked = host ? apps.filter((a) => hostMatches(a, host)) : apps;
  return { organization, apps: picked.map(appView) };
}
