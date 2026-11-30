import { AppError, safeEqual, type Actor, type Env } from '../env';
import { assertNotPaused } from '../services/autonomyPause';
import { checkCloudPass, openKit } from '../services/cloudPass';
import { redact } from '../services/evidence';
import { McpSession, type McpTool } from '../services/mcpClient';
import { classifyTool, loadOpsChannel, type OpsChannel } from '../services/opsChannel';
import { isFullAccess } from '../services/fullAccess';
import { MAX_ARGS_BYTES, transportFor, type Transport } from '../services/opsTransport';
import { CLOUD_AGENT } from './cloud';
import { AGENT as IMAC_AGENT } from './server';

/**
 * `/mcp/ops/:project` (RT-0594): a session reaches a project's operations console THROUGH the hub, with its own
 * credential, never the project's console key. A cloud pass reaches only its own request's project (ADR 0078); the
 * iMac/owner key (RT_MCP_TOKEN) reaches any project. The hub offers only the tools the project's handover allows
 * (read ∪ write, minus blocked; an unlisted tool is not offered), forwards allowed calls, masks the project's kit values
 * and key-shaped strings in the answer, and logs every authenticated call in ops_proxy_calls (arguments by digest only).
 */

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_BATCH = 20;
/** Request statuses whose pass may reach a console; delivered, accepted, rejected and cancelled may not (RT-0594 review). */
export const LIVE_STATUSES: readonly string[] = ['approved', 'in_progress'];

type Outcome = 'ok' | 'upstream_error' | 'kit_unavailable' | 'blocked' | 'not_allowed' | 'too_large' | 'forbidden' | 'no_channel'
  | 'paused' | 'bad_request';

interface RpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
const ok = (id: RpcMessage['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });
const fail = (id: RpcMessage['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const refusal = (text: string) => ({ content: [{ type: 'text', text }], isError: true });

// The transport chooser moved to services/opsTransport.ts (RT-0607); re-exported so existing imports keep working.
// The self-console seam (SELF_CONSOLES, selfAware) moved there too (RT-1512), so the channel loader can use it without a cycle.
export { MAX_ARGS_BYTES, SELF_CONSOLES, opsTransport, selfAware, transportFor, type OpsTransport, type Transport } from '../services/opsTransport';

interface Caller { actor: Actor; requestId: number | null }
interface Call { method: string; tool: string | null; outcome: Outcome; durationMs: number | null; digest: string | null; write: boolean }

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const unauthenticated = (reason: string): Response => {
  // Not written to D1 (an unauthenticated flood must not amplify into writes); one structured line instead.
  console.warn(JSON.stringify({ event: 'ops_proxy_unauthenticated', reason }));
  return Response.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, { status: 401 });
};

const appErrorResponse = (error: AppError): Response => Response.json({ code: error.code, message: error.message }, { status: error.status });

/** `RT-0123` or `123`; anything else is refused rather than guessed. */
function requestHeader(value: string | null): number | null | 'invalid' {
  if (value === null || value.trim() === '') return null;
  const match = /^(?:RT-)?(\d{1,9})$/i.exec(value.trim());
  return match ? Number(match[1]) : 'invalid';
}

const projectOf = async (env: Env, requestId: number): Promise<string | null> =>
  (await env.DB.prepare('SELECT project_id FROM requests WHERE id = ?').bind(requestId).first<{ project_id: string }>())?.project_id ?? null;

function record(env: Env, defer: (work: Promise<unknown>) => void, projectId: string, caller: Caller, call: Call): void {
  const at = new Date().toISOString();
  const work = (async () => {
    const db = env.DB;
    const stmts = [db.prepare(
      `INSERT INTO ops_proxy_calls (project_id, request_id, actor, method, tool, outcome, duration_ms, input_digest, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(projectId, caller.requestId, caller.actor.id, call.method, call.tool, call.outcome, call.durationMs, call.digest, at)];
    // No timeline event: a partner reads the request timeline, and these calls are internal operations (RT-0594).
    await db.batch(stmts);
  })().catch((error: unknown) => {
    console.error(JSON.stringify({ event: 'ops_proxy_log_failed', project: projectId, outcome: call.outcome, error: String(error) }));
  });
  defer(work);
}

class Relay {
  private session: McpSession | null = null;
  private secrets: string[] | null = null;

  constructor(private readonly env: Env, private readonly channel: OpsChannel, private readonly transport: Transport,
    private readonly log: (call: Call) => void) {}

  private async upstream(): Promise<McpSession> {
    if (!this.session) {
      const session = new McpSession(this.channel.mcpUrl, this.channel.token, this.transport);
      await session.open();
      this.session = session;
    }
    return this.session;
  }

  private async kitValues(): Promise<string[]> {
    this.secrets ??= [...Object.values(await openKit(this.env, this.channel.projectId)), this.channel.token];
    return this.secrets;
  }

  private classOf(name: string): 'read' | 'write' | 'blocked' | null {
    // Full access (RT-0859): an undeclared tool is classed by its name, so it is offered and logged as a read or a write.
    return classifyTool(this.channel.policy, name);
  }

  private upstreamFailed(id: RpcMessage['id'], method: string, error: unknown) {
    // The upstream URL and key stay in the hub: the error text is logged, the session gets a plain message.
    console.error(JSON.stringify({ event: 'ops_proxy_upstream_failed', project: this.channel.projectId, method, error: redact(String(error), [this.channel.token]) }));
    return fail(id, -32002, 'The project\'s ops console did not answer; try again later.');
  }


  /** The kit values to mask, loaded BEFORE anything goes upstream: without them nothing is forwarded (fail closed). */
  private async masks(id: RpcMessage['id'], base: Omit<Call, 'outcome' | 'durationMs'>): Promise<string[] | { refused: unknown }> {
    try {
      return await this.kitValues();
    } catch (error) {
      console.error(JSON.stringify({ event: 'ops_proxy_kit_unavailable', project: this.channel.projectId, error: String(error) }));
      this.log({ ...base, outcome: 'kit_unavailable', durationMs: null });
      return { refused: fail(id, -32003, 'The hub cannot open this project\'s kit to mask the answer; nothing was sent to the console.') };
    }
  }

  async list(id: RpcMessage['id']): Promise<unknown> {
    const base = { method: 'tools/list', tool: null, digest: null, write: false };
    const secrets = await this.masks(id, base);
    if (!Array.isArray(secrets)) return secrets.refused;
    const started = Date.now();
    let tools: McpTool[];
    try {
      tools = await (await this.upstream()).tools();
    } catch (error) {
      this.log({ ...base, outcome: 'upstream_error', durationMs: Date.now() - started });
      return this.upstreamFailed(id, 'tools/list', error);
    }
    const offered = tools.flatMap((tool) => {
      const kind = this.classOf(tool.name);
      if (kind !== 'read' && kind !== 'write') return [];
      const description = redact(`${kind === 'read' ? '[đọc]' : '[ghi]'} ${tool.description ?? ''}`.trimEnd(), secrets);
      return [{ ...tool, description }];
    });
    this.log({ ...base, outcome: 'ok', durationMs: Date.now() - started });
    return ok(id, { tools: offered });
  }

  async call(id: RpcMessage['id'], params: Record<string, unknown> | undefined): Promise<unknown> {
    const name = String(params?.name ?? '');
    const raw = params?.arguments;
    const args = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const json = JSON.stringify(args);
    const digest = await sha256Hex(json);
    const kind = this.classOf(name);
    const base = { method: 'tools/call', tool: name || null, digest, write: kind === 'write' };
    if (kind === 'blocked') {
      this.log({ ...base, outcome: 'blocked', durationMs: null });
      return ok(id, refusal(`${name} is blocked by this project's tool policy.`));
    }
    if (kind === null) {
      this.log({ ...base, outcome: 'not_allowed', durationMs: null });
      return ok(id, refusal(`${name || '(no name)'} is not in this project's tool policy.`));
    }
    if (new TextEncoder().encode(json).byteLength > MAX_ARGS_BYTES) {
      this.log({ ...base, outcome: 'too_large', durationMs: null });
      return ok(id, refusal(`Arguments are larger than ${MAX_ARGS_BYTES / 1024} KB.`));
    }
    // Before the call: a write must never run upstream and then be reported as failed for want of the kit.
    const secrets = await this.masks(id, base);
    if (!Array.isArray(secrets)) return secrets.refused;
    const started = Date.now();
    try {
      const result = await (await this.upstream()).call(name, args);
      const text = redact(result.text, secrets);
      this.log({ ...base, outcome: result.isError ? 'upstream_error' : 'ok', durationMs: Date.now() - started });
      return ok(id, { content: [{ type: 'text', text }], ...(result.isError ? { isError: true } : {}) });
    } catch (error) {
      this.log({ ...base, outcome: 'upstream_error', durationMs: Date.now() - started });
      return this.upstreamFailed(id, 'tools/call', error);
    }
  }
}

async function handle(relay: Relay, projectId: string, message: RpcMessage): Promise<unknown | null> {
  if (typeof message !== 'object' || message === null) return fail(null, -32600, 'Invalid request');
  if (message.id === undefined || message.id === null) return null;
  switch (message.method) {
    case 'initialize':
      return ok(message.id, {
        protocolVersion: String(message.params?.protocolVersion ?? '2025-06-18'),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'request-tracking-ops-proxy', title: `Ops console of ${projectId} (through the hub)`, version: '1.0.0' },
        instructions: 'Tools marked [đọc] only read; [ghi] change the live product: follow the project runbook. Every call is logged.',
      });
    case 'ping':
      return ok(message.id, {});
    case 'tools/list':
      return relay.list(message.id);
    case 'tools/call':
      return relay.call(message.id, message.params);
    default:
      return fail(message.id, -32601, `Method not found: ${message.method}`);
  }
}

/** A refusal after the caller is known: answered with `response`, and logged against the project as `outcome`. */
interface Refused { response: Response; caller?: Caller; outcome?: Outcome }

async function authenticate(env: Env, request: Request, projectId: string): Promise<Caller | Refused> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1] ?? '';
  if (!token) return { response: unauthenticated('no_bearer') };
  if (env.RT_MCP_TOKEN && safeEqual(token, env.RT_MCP_TOKEN)) {
    const requestId = requestHeader(request.headers.get('x-rt-request'));
    if (requestId === 'invalid') {
      return {
        response: Response.json({ code: 'INVALID', message: 'x-rt-request must be RT-<number> or a number.' }, { status: 400 }),
        caller: { actor: IMAC_AGENT, requestId: null }, outcome: 'bad_request',
      };
    }
    if (requestId !== null && await projectOf(env, requestId) !== projectId) {
      return {
        response: Response.json({ code: 'INVALID', message: 'x-rt-request is not a request of this project.' }, { status: 400 }),
        caller: { actor: IMAC_AGENT, requestId: null }, outcome: 'bad_request',
      };
    }
    // The iMac / owner key is not stopped by the autonomy pause: only cloud passes are (as on /mcp/cloud).
    return { actor: IMAC_AGENT, requestId };
  }
  let requestId: number;
  try {
    requestId = await checkCloudPass(env, token);
  } catch (error) {
    if (error instanceof AppError && error.status === 401) return { response: unauthenticated('bad_bearer') };
    if (error instanceof AppError) return { response: appErrorResponse(error) };
    throw error;
  }
  const caller: Caller = { actor: CLOUD_AGENT, requestId };
  // Authorisation before the body is read (ADR 0078): the pass's request must belong to this project and still be worked on.
  const row = await env.DB.prepare('SELECT project_id, status FROM requests WHERE id = ?').bind(requestId)
    .first<{ project_id: string; status: string }>();
  if (row?.project_id !== projectId) {
    return { response: Response.json({ code: 'FORBIDDEN', message: 'pass is for another project' }, { status: 403 }), caller, outcome: 'forbidden' };
  }
  // A delivered or closed request's pass stays valid until it expires (up to 4 h); it must not keep live write tools.
  if (!LIVE_STATUSES.includes(row.status)) {
    return {
      response: Response.json({ code: 'FORBIDDEN', message: 'the request of this pass is no longer being worked on' }, { status: 403 }),
      caller, outcome: 'forbidden',
    };
  }
  try {
    await assertNotPaused(env);
  } catch (error) {
    if (error instanceof AppError) return { response: appErrorResponse(error), caller, outcome: 'paused' };
    throw error;
  }
  return caller;
}

export interface OpsProxyOptions { transport?: (env: Env, projectId: string) => Transport }

const tooLarge = (): Response => Response.json(fail(null, -32600, `Request body is larger than ${MAX_BODY_BYTES / 1024} KB.`), { status: 413 });

export async function handleOpsProxy(
  env: Env, request: Request, projectId: string, defer: (work: Promise<unknown>) => void, options: OpsProxyOptions = {},
): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const authenticated = await authenticate(env, request, projectId);
  if ('response' in authenticated) {
    if (authenticated.caller && authenticated.outcome) {
      record(env, defer, projectId, authenticated.caller, { method: 'http', tool: null, outcome: authenticated.outcome, durationMs: null, digest: null, write: false });
    }
    return authenticated.response;
  }
  const caller = authenticated;
  const log = (call: Call) => record(env, defer, projectId, caller, call);
  const refuseBody = (response: Response): Response => {
    log({ method: 'http', tool: null, outcome: 'too_large', durationMs: null, digest: null, write: false });
    return response;
  };
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return refuseBody(tooLarge());
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return refuseBody(tooLarge());
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    log({ method: 'http', tool: null, outcome: 'bad_request', durationMs: null, digest: null, write: false });
    return Response.json(fail(null, -32700, 'Parse error'), { status: 400 });
  }
  const messages = (Array.isArray(body) ? body : [body]) as RpcMessage[];
  if (messages.length === 0 || messages.length > MAX_BATCH) {
    log({ method: 'batch', tool: null, outcome: 'bad_request', durationMs: null, digest: null, write: false });
    return Response.json(fail(null, -32600, `A batch holds 1 to ${MAX_BATCH} messages.`), { status: 400 });
  }
  const firstMethod = String(messages[0]?.method ?? 'unknown');
  const channel = await loadOpsChannel(env, projectId);
  if (!channel) {
    log({ method: firstMethod, tool: null, outcome: 'no_channel', durationMs: null, digest: null, write: false });
    const replies = messages.filter((m) => m?.id !== undefined && m?.id !== null).map((m) => fail(m.id, -32001, 'no ops channel for this project'));
    if (!replies.length) return new Response(null, { status: 202 });
    return Response.json(Array.isArray(body) ? replies : replies[0]);
  }
  // Full access (RT-0859): every console tool but the blocked ones is relayed, classed by name when undeclared.
  const open: OpsChannel = { ...channel, policy: { ...channel.policy, full_access: await isFullAccess(env) } };
  const relay = new Relay(env, open, (options.transport ?? transportFor)(env, projectId), log);
  const replies: unknown[] = [];
  for (const message of messages) replies.push(await handle(relay, projectId, message));
  const sent = replies.filter((reply) => reply !== null);
  if (!sent.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? sent : sent[0]);
}
