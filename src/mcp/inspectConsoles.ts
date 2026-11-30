import type { Env } from '../env';
import type { AccessReader } from '../services/accessPeople';
import {
  PROBE_EXACT, PROBE_METHODS, PROBE_PREFIXES, browserConsoleCapture, consoleHosts, isHostName, isProbePath, probe,
  type ConsoleCapture, type ProbeMethod,
} from '../services/consoleProbe';
import { readAccessConfig } from '../services/accessConfig';
import { base64 } from '../services/triageImages';
import type { McpResult } from './inspectEvidence';

/**
 * Console tools of the read-only inspection console (RT-0297, for RT-0255; ADR 0050): the platform console hosts, a
 * screenshot of one as an untrusted device sees it, and a GET/HEAD probe of an allow-listed machine path on one. No
 * identity, key or cookie is ever sent; every call is written to inspect_reads (request 0 when none was named).
 */

/** Calls of the two outbound tools per hour, across all callers: enough for a check, too few to hammer a console. */
export const CONSOLE_CALLS_PER_HOUR = 60;

const host = { type: 'string', description: 'A console host from console_hosts, e.g. "console.example.com" (host only, no scheme or path).' };
const id = { type: 'string', description: 'The request being checked, e.g. "RT-0255" (written to the log).' };

export const CONSOLE_TOOLS = [
  {
    name: 'console_hosts',
    description: 'The platform consoles behind Cloudflare Access (the hosts handed out to superadmins, one per app) with their app names, plus the paths console_probe accepts. Read only, logged.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'console_screenshot',
    description: 'Screenshot of a console host as a device that is NOT trusted sees it: fresh browser, no cookie, no session, no identity. Returns the redirect chain (each main-frame hop with its status, queries hidden), the final URL, what the final page shows as text (read that, the picture may not reach you) and any form post that was blocked (nothing is ever submitted). Shows whether the bare host alone leads to single sign-on. The trusted-device view is not offered: it would need a console identity (ADR 0050). Logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'host'],
      properties: {
        id, host,
        viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Screen size, default desktop (1280 wide); mobile is 390 wide.' },
      },
    },
  },
  {
    name: 'console_probe',
    description: `Calls one machine path (API, webhook, MCP) on a console host and returns only the status code, a few response headers (location with its query hidden, content-type, www-authenticate, cache-control, server, allow, security headers) and the time taken, never the body. GET or HEAD only, no key, no cookie, redirects not followed. Paths: exactly ${PROBE_EXACT.join(', ')} or under ${PROBE_PREFIXES.join(', ')}; no query string. At most ${CONSOLE_CALLS_PER_HOUR} console calls per hour. Logged.`,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'host', 'path'],
      properties: {
        id, host,
        path: { type: 'string', description: 'Path on the host, e.g. "/api/v1/health" or "/mcp".' },
        method: { type: 'string', enum: PROBE_METHODS, description: 'GET (default) or HEAD.' },
      },
    },
  },
  {
    name: 'access_config',
    description: 'Cloudflare Access settings of the platform: the organisation (auth domain, session length, MFA methods allowed_authenticators and mfa_disabled_for_users) and each console app (name, domain, session length, mfa = null when it inherits the organisation). Whitelisted fields only, no policies, e-mail lists or ids. When the token cannot read the organisation, organization says so and the apps are still returned. Read only, logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id, host: { type: 'string', description: 'Optional: only the app serving this console host.' } },
    },
  },
] as const;

export const CONSOLE_TOOL_NAMES: readonly string[] = CONSOLE_TOOLS.map((tool) => tool.name);

const json = (value: unknown, isError = false): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

async function logRead(env: Env, requestId: number, tool: string, detail: string | null, found: boolean): Promise<void> {
  await env.DB.prepare('INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(requestId, tool, detail, 'inspect', new Date().toISOString()).run();
  console.log(JSON.stringify({ event: 'inspect_read', request: requestId, tool, detail, found }));
}

async function overLimit(env: Env): Promise<boolean> {
  const since = new Date(Date.now() - 3600_000).toISOString();
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM inspect_reads WHERE tool IN ('console_screenshot', 'console_probe') AND created_at >= ?",
  ).bind(since).first<{ n: number }>();
  return Number(row?.n ?? 0) >= CONSOLE_CALLS_PER_HOUR;
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');

export interface ConsolePorts { reader?: AccessReader; capture?: ConsoleCapture; fetcher?: typeof fetch }

/** The console list, or null when Access cannot be read here; a failed read is logged by the reader and rethrown as null. */
async function hostsOrNull(env: Env, ports: ConsolePorts) {
  try {
    return await consoleHosts(env, ports.reader);
  } catch (error) {
    console.error(JSON.stringify({ event: 'console_hosts_failed', error: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

/** The host argument, checked against the Access consoles; an error result when it is not one of them. */
async function knownHost(env: Env, args: Record<string, unknown>, ports: ConsolePorts): Promise<string | McpResult> {
  const asked = str(args.host);
  if (!isHostName(asked)) return json({ code: 'INVALID', message: 'host must be a host name from console_hosts, e.g. "console.example.com".' }, true);
  const hosts = await hostsOrNull(env, ports);
  if (hosts === null) return json({ code: 'UNAVAILABLE', message: 'The hub cannot read Cloudflare Access right now, so it has no console list.' }, true);
  if (!hosts.some((h) => h.host === asked)) {
    return json({ code: 'NOT_ALLOWED', message: `${asked} is not a console host.`, hosts: hosts.map((h) => h.host) }, true);
  }
  return asked;
}

async function listHosts(env: Env, ports: ConsolePorts): Promise<McpResult> {
  const hosts = await hostsOrNull(env, ports);
  await logRead(env, 0, 'console_hosts', null, hosts !== null);
  if (hosts === null) return json({ code: 'UNAVAILABLE', message: 'The hub cannot read Cloudflare Access right now, so it has no console list.' }, true);
  return json({ hosts, probe_paths: { exact: PROBE_EXACT, prefixes: PROBE_PREFIXES }, methods: PROBE_METHODS });
}

async function screenshot(env: Env, requestId: number, args: Record<string, unknown>, ports: ConsolePorts): Promise<McpResult> {
  const viewport = args.viewport ?? 'desktop';
  if (viewport !== 'desktop' && viewport !== 'mobile') return json({ code: 'INVALID', message: 'viewport must be "desktop" or "mobile".' }, true);
  const checked = await knownHost(env, args, ports);
  if (typeof checked !== 'string') return checked;
  if (await overLimit(env)) return json({ code: 'RATE_LIMITED', message: `At most ${CONSOLE_CALLS_PER_HOUR} console calls per hour; try again later.` }, true);
  const shooter = ports.capture ?? (env.BROWSER ? browserConsoleCapture(env.BROWSER) : null);
  if (!shooter) {
    await logRead(env, requestId, 'console_screenshot', checked, false);
    return json({ code: 'UNAVAILABLE', message: 'Browser rendering is not configured on this hub.' }, true);
  }
  const url = `https://${checked}/`;
  let shot;
  try {
    shot = await shooter(url, viewport);
  } catch (error) {
    await logRead(env, requestId, 'console_screenshot', checked, false);
    console.error(JSON.stringify({ event: 'console_screenshot_failed', request: requestId, host: checked, error: error instanceof Error ? error.message : String(error) }));
    return json({ code: 'CAPTURE_FAILED', message: 'The console could not be captured; try again shortly.' }, true);
  }
  await logRead(env, requestId, 'console_screenshot', checked, true);
  const meta = {
    request: requestId, host: checked, url, device: 'untrusted (no cookie, no session, no identity)', viewport,
    taken_at: new Date().toISOString(), hops: shot.hops, final_url: shot.final_url, blocked_posts: shot.blocked, seen: shot.seen,
  };
  return { content: [{ type: 'text', text: JSON.stringify(meta, null, 1) }, { type: 'image', data: base64(shot.png), mimeType: 'image/png' }] };
}

async function probeTool(env: Env, requestId: number, args: Record<string, unknown>, ports: ConsolePorts): Promise<McpResult> {
  const path = typeof args.path === 'string' ? args.path.trim() : '';
  const method = (typeof args.method === 'string' ? args.method.toUpperCase() : 'GET') as ProbeMethod;
  if (!PROBE_METHODS.includes(method)) return json({ code: 'INVALID', message: 'method must be GET or HEAD.' }, true);
  if (!isProbePath(path)) {
    return json({ code: 'NOT_ALLOWED', message: `path must be exactly ${PROBE_EXACT.join(', ')} or start with ${PROBE_PREFIXES.join(', ')}, with no query string.` }, true);
  }
  const checked = await knownHost(env, args, ports);
  if (typeof checked !== 'string') return checked;
  if (await overLimit(env)) return json({ code: 'RATE_LIMITED', message: `At most ${CONSOLE_CALLS_PER_HOUR} console calls per hour; try again later.` }, true);
  const detail = `${method} ${checked}${path}`.slice(0, 250);
  let result;
  try {
    result = await probe(checked, path, method, ports.fetcher);
  } catch (error) {
    await logRead(env, requestId, 'console_probe', detail, false);
    console.error(JSON.stringify({ event: 'console_probe_failed', request: requestId, detail, error: error instanceof Error ? error.message : String(error) }));
    return json({ code: 'PROBE_FAILED', message: 'The host did not answer (network error or 15 s timeout).' }, true);
  }
  await logRead(env, requestId, 'console_probe', detail, true);
  return json({ request: requestId, ...result, taken_at: new Date().toISOString() });
}

async function accessConfig(env: Env, requestId: number, args: Record<string, unknown>, ports: ConsolePorts): Promise<McpResult> {
  const asked = str(args.host);
  if (asked !== '' && !isHostName(asked)) return json({ code: 'INVALID', message: 'host must be a host name from console_hosts, e.g. "console.example.com".' }, true);
  let config;
  try {
    config = await readAccessConfig(env, asked, ports.reader);
  } catch (error) {
    await logRead(env, requestId, 'access_config', asked || null, false);
    console.error(JSON.stringify({ event: 'access_config_failed', request: requestId, error: error instanceof Error ? error.message : String(error) }));
    return json({ code: 'UNAVAILABLE', message: 'The hub cannot read the Cloudflare Access apps right now.' }, true);
  }
  await logRead(env, requestId, 'access_config', asked || null, config !== null);
  if (config === null) return json({ code: 'UNAVAILABLE', message: 'Cloudflare Access reading is not configured on this hub (ACCESS_READ_TOKEN, CF_ACCOUNT_ID).' }, true);
  return json({ request: requestId, ...config, taken_at: new Date().toISOString() });
}

/** Runs one console tool; undefined when `name` is not one of them. `requestId` is null when no request was named. */
export async function callConsoleTool(
  env: Env, name: string, requestId: number | null, args: Record<string, unknown>, ports: ConsolePorts = {},
): Promise<McpResult | undefined> {
  if (name === 'console_hosts') return listHosts(env, ports);
  if (name !== 'console_screenshot' && name !== 'console_probe' && name !== 'access_config') return undefined;
  if (requestId === null) return json({ code: 'INVALID', message: 'id is required, e.g. "RT-0255".' }, true);
  if (name === 'access_config') return accessConfig(env, requestId, args, ports);
  return name === 'console_screenshot' ? screenshot(env, requestId, args, ports) : probeTool(env, requestId, args, ports);
}
