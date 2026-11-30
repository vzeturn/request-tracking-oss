import { AppError, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { assertAdmin, listSessionPeople, targetOrg, type SessionPerson } from './accessSessions';

/**
 * Zero-trust platform accounts (RT-0228, ADR 0040): nobody holds a console password or an app MFA any more. A person
 * opens a console link on a device, proves their e-mail with a one-time code and enrols Touch ID; Cloudflare Access
 * then trusts that device for the session length. Organisation admins hand out that link, see each person's consoles,
 * live sessions and last sign-in, and cut sessions (accessSessions.ts). Read through a token that can only read Access
 * users and apps; partners see only their organisation's people.
 */

export interface AccessConsole { name: string; url: string }
export interface AccessPerson extends SessionPerson { enrolled: boolean; last_login: string; consoles: AccessConsole[] }
export interface AccessPeople { configured: boolean; launcher_url: string; enrol_url: string; people: AccessPerson[] }
export interface AccessSession { console: string; hostname: string; issued_at: string; expires_at: string }
export interface LastSeen { at: string; country: string; methods: string[]; ip: string; warp: boolean }
export interface FailedLogin { at: string; console: string }
export interface AccessPersonDetail extends AccessPerson {
  launcher_url: string; enrol_url: string; last_seen: LastSeen | null; sessions: AccessSession[]; failed_logins: FailedLogin[];
}

type CfUser = { id: string; email: string; last_successful_login?: string | null };
type CfRule = { email?: { email?: string }; email_domain?: { domain?: string }; everyone?: unknown };
export type CfMfa = { allowed_authenticators?: unknown; mfa_disabled_for_users?: unknown; session_duration?: unknown; required_aaguids?: unknown };
export type CfOrganization = { auth_domain?: string; session_duration?: string; mfa_config?: CfMfa };
export type CfApp = {
  name: string; domain?: string; session_duration?: string; mfa_config?: CfMfa; destinations?: Array<{ type?: string; uri?: string }>;
  policies?: Array<{ decision?: string; include?: CfRule[] }>;
};

/** Read-only view of the Access organisation; the HTTP one is the default, tests stub fetch. */
export interface AccessReader {
  users(env: Env): Promise<CfUser[]>;
  apps(env: Env): Promise<CfApp[]>;
  /** The organisation's own settings (needs "Access: Organizations Read"); optional so older stubs still fit. */
  organization?(env: Env): Promise<CfOrganization>;
  detail(env: Env, userId: string): Promise<{ sessions: unknown; lastSeen: unknown; failed: unknown }>;
}

export const readerConfigured = (env: Env): boolean => Boolean(env.ACCESS_READ_TOKEN && env.CF_ACCOUNT_ID);

async function cf<T>(env: Env, path: string): Promise<T> {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/access/${path}`, {
    headers: { Authorization: `Bearer ${env.ACCESS_READ_TOKEN}` },
  });
  const data = (await response.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: Array<{ code?: number; message?: string }> };
  if (!response.ok || data.success !== true) {
    const first = data.errors?.[0];
    console.error(JSON.stringify({ event: 'access_read_failed', path: path.split('/')[0], status: response.status, code: first?.code, message: first?.message }));
    throw new AppError(502, 'ACCESS_UNAVAILABLE', 'Không đọc được dữ liệu Cloudflare Access. Đã ghi nhật ký; thử lại sau ít phút.', { upstream_status: String(response.status) });
  }
  return data.result as T;
}

export const httpAccessReader: AccessReader = {
  users: (env) => cf<CfUser[]>(env, 'users?per_page=1000'),
  apps: (env) => cf<CfApp[]>(env, 'apps'),
  organization: (env) => cf<CfOrganization>(env, 'organizations'),
  detail: async (env, id) => {
    const [sessions, lastSeen, failed] = await Promise.all([
      cf<unknown>(env, `users/${id}/active_sessions`), cf<unknown>(env, `users/${id}/last_seen_identity`), cf<unknown>(env, `users/${id}/failed_logins`),
    ]);
    return { sessions, lastSeen, failed };
  },
};

const launcherOf = (env: Env): string => `https://${env.ACCESS_TEAM_DOMAIN}`;
const isoOf = (value: unknown): string => {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value * 1000).toISOString();
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return '';
};
const text = (value: unknown, max = 200): string => (typeof value === 'string' ? value.slice(0, max) : '');

const hostOf = (uri: string): string => uri.split('/')[0]!.toLowerCase();

/**
 * The host to hand out for an app: its destination on the preferred console domain when it has one (RT-0238: consoles
 * live at <app>.<console domain> while older names stay as extra destinations), else its main domain. Only the
 * host (RT-0255): the console's home page sends a superadmin through single sign-on by itself, so no /sso-style path.
 */
export function consoleUri(app: CfApp, preferredDomain = ''): string {
  const suffix = preferredDomain.trim().toLowerCase();
  if (suffix) {
    const hit = (app.destinations ?? []).find((d) => {
      const host = hostOf(d.uri ?? '');
      return (d.type ?? 'public') === 'public' && (host === suffix || host.endsWith(`.${suffix}`));
    });
    if (hit?.uri) return hostOf(hit.uri);
  }
  return hostOf(app.domain ?? '');
}

/** The consoles a signed-in person may open, for the trust link's landing page; none when the hub cannot read Access. */
export async function consolesOf(env: Env, email: string, reader: AccessReader = httpAccessReader): Promise<AccessConsole[]> {
  if (!readerConfigured(env)) return [];
  return consolesFor(await reader.apps(env), email.toLowerCase(), env.ACCESS_CONSOLE_DOMAIN);
}

/** Consoles a person may open: apps whose allow policy names their e-mail or their e-mail's domain. */
export function consolesFor(apps: CfApp[], email: string, preferredDomain = ''): AccessConsole[] {
  const domain = email.split('@')[1] ?? '';
  const seen = new Set<string>();
  const out: AccessConsole[] = [];
  for (const app of apps) {
    const uri = consoleUri(app, preferredDomain);
    if (!uri) continue;
    const allowed = (app.policies ?? []).some((p) => p.decision === 'allow' && (p.include ?? []).some((rule) =>
      rule.email?.email?.toLowerCase() === email || (domain !== '' && rule.email_domain?.domain?.toLowerCase() === domain)));
    const url = `https://${uri}`;
    if (allowed && !seen.has(url)) { seen.add(url); out.push({ name: app.name, url }); }
  }
  return out;
}

/** "113.161.x.x" / "2001:ee0::…": enough to tell home from abroad, not enough to locate the person. */
export function maskIp(ip: string): string {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return `${ip.split('.').slice(0, 2).join('.')}.x.x`;
  if (ip.includes(':')) return `${ip.split(':').slice(0, 2).join(':')}::…`;
  return '';
}

/** Everyone the viewer administers, with their consoles and last sign-in when the hub can read Access. */
export async function listAccessPeople(ctx: Ctx, reader: AccessReader = httpAccessReader): Promise<AccessPeople> {
  return (await peopleWithUsers(ctx, reader)).list;
}

async function peopleWithUsers(ctx: Ctx, reader: AccessReader): Promise<{ list: AccessPeople; users: CfUser[] }> {
  const base = await listSessionPeople(ctx);
  const env = ctx.env;
  const links = { launcher_url: launcherOf(env), enrol_url: `${launcherOf(env)}/AddMfaDevice` };
  if (!readerConfigured(env)) {
    return { users: [], list: { configured: false, ...links, people: base.map((p) => ({ ...p, enrolled: false, last_login: '', consoles: [] })) } };
  }
  const [users, apps] = await Promise.all([reader.users(env), reader.apps(env)]);
  const byEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));
  const people = base.map((p) => {
    const user = byEmail.get(p.email.toLowerCase());
    return { ...p, enrolled: Boolean(user), last_login: isoOf(user?.last_successful_login), consoles: consolesFor(apps, p.email.toLowerCase(), env.ACCESS_CONSOLE_DOMAIN) };
  });
  return { users, list: { configured: true, ...links, people } };
}

function sessionsOf(raw: unknown): AccessSession[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((s: { expiration?: unknown; metadata?: { iat?: unknown; apps?: Record<string, { hostname?: unknown; name?: unknown }> } }) => {
    const apps = Object.values(s?.metadata?.apps ?? {});
    const issued = isoOf(s?.metadata?.iat);
    const expires = isoOf(s?.expiration);
    return apps.map((a) => ({ console: text(a.name), hostname: text(a.hostname), issued_at: issued, expires_at: expires }));
  }).slice(0, 50);
}

function lastSeenOf(raw: unknown): LastSeen | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { iat?: unknown; geo?: { country?: unknown }; amr?: unknown; ip?: unknown; is_warp?: unknown };
  const at = isoOf(r.iat);
  if (!at) return null;
  return {
    at, country: text(r.geo?.country, 8), methods: Array.isArray(r.amr) ? r.amr.filter((m): m is string => typeof m === 'string').slice(0, 5) : [],
    ip: maskIp(text(r.ip, 64)), warp: r.is_warp === true,
  };
}

function failedOf(raw: unknown): FailedLogin[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((f: { metadata?: { datetime?: unknown; app_name?: unknown } }) => ({ at: isoOf(f?.metadata?.datetime), console: text(f?.metadata?.app_name) }))
    .filter((f) => f.at).slice(0, 20);
}

/** One person's devices and sessions; a partner admin reaches only their own organisation. */
export async function accessPersonDetail(ctx: Ctx, emailRaw: string, reader: AccessReader = httpAccessReader): Promise<AccessPersonDetail> {
  await assertAdmin(ctx);
  const email = emailRaw.trim().toLowerCase().slice(0, 200);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw invalid('E-mail không hợp lệ.');
  await targetOrg(ctx, email);
  const { list, users } = await peopleWithUsers(ctx, reader);
  const person = list.people.find((p) => p.email.toLowerCase() === email);
  if (!person) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy người dùng này.');
  const empty = { launcher_url: list.launcher_url, enrol_url: list.enrol_url, last_seen: null, sessions: [], failed_logins: [] };
  if (!list.configured || !person.enrolled) return { ...person, ...empty };
  const user = users.find((u) => u.email.toLowerCase() === email);
  if (!user) return { ...person, ...empty };
  const raw = await reader.detail(ctx.env, encodeURIComponent(user.id));
  return { ...person, ...empty, sessions: sessionsOf(raw.sessions), last_seen: lastSeenOf(raw.lastSeen), failed_logins: failedOf(raw.failed) };
}
