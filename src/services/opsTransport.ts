import type { Env } from '../env';
import { openKit } from './cloudPass';

/**
 * How the hub reaches a project's ops channel (RT-0607, ADR 0096): the one chooser every path uses (/mcp/ops, the signal
 * sweep, the ops agent, the acceptance check, the library pages). Given the Worker's bindings and a project id it returns
 * a transport: a fetch that sends a call to the channel's `mcp_url` the right way.
 * - `service`: a Service binding `OPS_<PROJECT_ID>` (Worker to Worker); the URL is sent as is.
 * - `vpc`: a Workers VPC binding `OPS_<PROJECT_ID>` (listed in the var OPS_VPC_BINDINGS). A VPC http service has only an
 *   http_port, so the URL is sent with `http://` (host, path and query kept).
 * - `internet`: no binding; plain fetch to the URL, as before.
 * - `access`: no binding, but the project's kit holds a Cloudflare Access service token (RT-0609, ADR 0099): every call
 *   carries `CF-Access-Client-Id` and `CF-Access-Client-Secret` on top of the Bearer. A project with a binding AND a
 *   service token keeps its binding kind and still sends the two headers.
 * - `self`: the channel is the hub's own console (request-tracking's /mcp/inspect, RT-1512): every call is served
 *   in-process by the console the composition root registers (useSelfConsole). See selfConsoleTransport.
 * The Access token is found by `resolveOpsTransport` (async: it reads the kit's names, and opens the kit only when both
 * names are there). `transportFor` resolves lazily on the first call, so the sync seams send the headers too.
 */

export type Transport = typeof fetch;
export type OpsTransportKind = 'internet' | 'service' | 'vpc' | 'access' | 'self';

export interface OpsTransport {
  kind: OpsTransportKind;
  /** The binding the call goes through; null for `internet`, `access` and `self`. */
  binding: string | null;
  /** True when every call also carries the project's Cloudflare Access service token (RT-0609). */
  access?: boolean;
  /** Sends a call to the channel's mcp_url, rewritten and with extra headers as the kind requires. */
  fetch: Transport;
  /**
   * The project's kit values, to mask in what the console answers before a model sees it (as the /mcp/ops relay does).
   * Throws when the kit cannot be opened; a caller then sends nothing (fail closed). Absent on hand-built transports.
   */
  kitValues?: () => Promise<string[]>;
}

/** Arguments of one tool call larger than this are refused without calling the console (/mcp/ops and hub-side tools). */
export const MAX_ARGS_BYTES = 64 * 1024;

/**
 * The `vpc_services` bindings that are ops channels: the wrangler var OPS_VPC_BINDINGS, comma-separated (RT-1541: the
 * bindings belong to one deployment, so the list is config, not code). scripts/wrangler-config.mjs refuses a deploy
 * config whose list differs from its OPS_* vpc_services; a VPC binding that is not an ops channel is not listed.
 */
export const vpcOpsBindings = (env: Env): string[] =>
  (env.OPS_VPC_BINDINGS ?? '').split(',').map((name) => name.trim()).filter(Boolean);

export const bindingName = (projectId: string): string => `OPS_${projectId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

const hasFetch = (value: unknown): value is { fetch: Transport } =>
  typeof value === 'object' && value !== null && typeof (value as { fetch?: unknown }).fetch === 'function';

/** What a kind changes on the way out. Absent fields leave the call untouched. */
interface Shape {
  rewrite?: (url: URL) => URL;
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
}

/** A VPC http service listens on http only: same host, path and query over `http:`. */
export function toHttp(url: URL): URL {
  const next = new URL(url.toString());
  next.protocol = 'http:';
  return next;
}

function shapeOf(kind: OpsTransportKind): Shape {
  return kind === 'vpc' ? { rewrite: toHttp } : {};
}

/** `send` with the shape applied; when the shape changes nothing, `send` itself (no extra copy of the request). */
function wrap(send: Transport, shape: Shape): Transport {
  if (!shape.rewrite && !shape.headers) return send;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = shape.rewrite ? shape.rewrite(new URL(request.url)) : new URL(request.url);
    const headers = new Headers(request.headers);
    for (const [name, value] of Object.entries(shape.headers ? await shape.headers() : {})) headers.set(name, value);
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
    // With headers added (the Access token), a redirect is never followed: it could hand them to another host.
    const redirect: RequestInit['redirect'] = shape.headers ? 'manual' : request.redirect;
    return send(url.toString(), { method: request.method, headers, body, signal: request.signal, redirect });
  }) as Transport;
}

/**
 * The global fetch, called unbound. workerd throws "Illegal invocation" when fetch runs with `this` set to anything but
 * the global scope, and callers invoke `transport.fetch(...)` as a method of the transport object (RT-0629).
 */
const plainFetch: Transport = ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as Transport;

/** The project's kit values, to mask in a console's answers (see OpsTransport.kitValues). */
const kitValuesOf = (env: Env, projectId: string) => async (): Promise<string[]> => Object.values(await openKit(env, projectId));

/** The transport of a project's ops channel, from its bindings alone (no Access service token; see resolveOpsTransport). */
export function opsTransport(env: Env, projectId: string): OpsTransport {
  const name = bindingName(projectId);
  const binding = (env as unknown as Record<string, unknown>)[name];
  const kitValues = kitValuesOf(env, projectId);
  if (!hasFetch(binding)) return { kind: 'internet', binding: null, fetch: plainFetch, kitValues };
  const kind: OpsTransportKind = vpcOpsBindings(env).includes(name) ? 'vpc' : 'service';
  return { kind, binding: name, fetch: wrap(binding.fetch.bind(binding), shapeOf(kind)), kitValues };
}

/**
 * Kit names of a project's Cloudflare Access service token (RT-0609): `OPS_<PROJECT_ID>_CF_ACCESS_CLIENT_ID` and
 * `..._SECRET`, e.g. `OPS_SHOP_API_CF_ACCESS_CLIENT_ID`. Both must be set for the kind to apply.
 */
export const accessKitNames = (projectId: string): { id: string; secret: string } => {
  const base = `${bindingName(projectId)}_CF_ACCESS_CLIENT`;
  return { id: `${base}_ID`, secret: `${base}_SECRET` };
};

async function kitHas(env: Env, projectId: string, names: string[]): Promise<boolean> {
  const row = await env.DB.prepare('SELECT names FROM cloud_kits WHERE project_id = ?').bind(projectId).first<{ names: string }>();
  if (!row) return false;
  const present = new Set(JSON.parse(row.names) as string[]);
  return names.every((n) => present.has(n));
}

/** The two Access headers, opened from the kit at call time. Throws (nothing is sent) when they cannot be read. */
async function accessHeaders(env: Env, projectId: string): Promise<Record<string, string>> {
  const names = accessKitNames(projectId);
  const kit = await openKit(env, projectId);
  const id = kit[names.id]?.trim();
  const secret = kit[names.secret]?.trim();
  // The error names the kit keys, never their values.
  if (!id || !secret) throw new Error(`Access service token ${names.id}/${names.secret} is missing from the ${projectId} kit`);
  return { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret };
}

/**
 * The full transport of a project's ops channel: `opsTransport`, plus the Access service token when the project's kit
 * holds one. A project without it gets exactly `opsTransport` (one read of the kit's names, no decryption).
 */
export async function resolveOpsTransport(env: Env, projectId: string): Promise<OpsTransport> {
  const base = opsTransport(env, projectId);
  const names = accessKitNames(projectId);
  if (!(await kitHas(env, projectId, [names.id, names.secret]))) return base;
  const kind: OpsTransportKind = base.kind === 'internet' ? 'access' : base.kind;
  return { ...base, kind, access: true, fetch: wrap(base.fetch, { headers: () => accessHeaders(env, projectId) }) };
}

/**
 * The fetch of a project's ops channel for the sync seams (/mcp/ops, ADR 0091; the signal sweep). The transport is
 * resolved on the first call and kept for the next ones; a failed resolution is not kept, so the next call tries again.
 */
export function transportFor(env: Env, projectId: string): Transport {
  let resolved: Promise<OpsTransport> | null = null;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    resolved ??= resolveOpsTransport(env, projectId).catch((error: unknown) => { resolved = null; throw error; });
    return (await resolved).fetch(input, init);
  }) as Transport;
}

/** Hub paths that are an ops console and may be served in-process (the inspection console). */
export const SELF_CONSOLES: readonly string[] = ['/mcp/inspect'];

/**
 * A channel that points back at the hub itself (request-tracking's own console, /mcp/inspect) cannot go over the network:
 * a Worker fetching its own hostname gets HTTP 522. Such a call is dispatched in-process instead; every other host goes to `base`.
 */
export function selfAware(base: Transport, selfHost: string, dispatch: (request: Request) => Response | Promise<Response>): Transport {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.host !== selfHost) return base(request);
    // Allow-list, not deny-list: any other path on this host (the relay itself, also percent-encoded) could recurse.
    if (!SELF_CONSOLES.includes(url.pathname)) throw new Error('ops channel points at a hub path that is not an ops console');
    return dispatch(request);
  }) as Transport;
}

/** Serves one request to the hub's own ops console in-process (its Bearer is still checked there). */
export type SelfConsole = (env: Env, request: Request) => Response | Promise<Response>;
let selfConsole: SelfConsole | null = null;

/** Composition root only (src/index.ts): registers the in-process console; null removes it (tests). */
export function useSelfConsole(serve: SelfConsole | null): void {
  selfConsole = serve;
}

/**
 * The transport of a channel whose mcp_url is the hub's own console (RT-1512): kind `self`, every call served in-process.
 * Its URL cannot be handed to Anthropic's MCP connector (the Access gate of MCP_ACCESS_ENFORCE refuses a call without an
 * Access token) nor fetched by the Worker (522 on its own host), so the hub runs the tools itself, as for a binding.
 * Null for any other URL, or when no console is registered: the caller then uses the chooser (resolveOpsTransport).
 */
export function selfConsoleTransport(env: Env, projectId: string, mcpUrl: string): OpsTransport | null {
  const serve = selfConsole;
  if (!serve) return null;
  const host = new URL(env.PUBLIC_URL).host;
  const url = new URL(mcpUrl);
  if (url.host !== host || !SELF_CONSOLES.includes(url.pathname)) return null;
  return { kind: 'self', binding: null, fetch: selfAware(plainFetch, host, (request) => serve(env, request)), kitValues: kitValuesOf(env, projectId) };
}

/** True when the channel is not reached by URL from the Internet alone (a binding, Access headers or the hub's own
 * console), so a model on Anthropic's servers cannot reach it: the hub runs the tools itself. */
export const viaBinding = (transport: OpsTransport | undefined): transport is OpsTransport =>
  transport !== undefined && transport.kind !== 'internet';
