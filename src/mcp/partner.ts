import { AppError, type Env } from '../env';
import type { Ctx } from '../services/context';
import { PartnerAuthError, auditCall, countCall, verifyPartnerKey, type VerifiedKey } from '../services/partnerKeys';
import { PARTNER_TOOLS, requestIdOf } from './partnerTools';

/**
 * `/mcp/partner` (RT-0523, ADR 0085): the door of a partner organisation's own AI agent. Its bearer is a partner agent key
 * bound to one organisation (services/partnerKeys.ts); every call runs as a partner Actor of that organisation, so it sees
 * and touches only that organisation's projects and requests, and only through the whitelist in partnerTools.ts. Each
 * call is rate limited per key and written to partner_agent_audit (ids and outcome only).
 */

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BATCH = 20;
/** JSON-RPC error codes of this door (documented in docs/PARTNER_AGENT.md). */
export const UNAUTHORIZED = -32001;
export const RATE_LIMITED = -32029;

interface RpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
const ok = (id: RpcMessage['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });
const fail = (id: RpcMessage['id'], code: number, message: string, data?: unknown) =>
  ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
const toolError = (code: string, message: string) => ({ content: [{ type: 'text', text: `${code}: ${message}` }], isError: true });

interface Reply { body: unknown; retryAfter?: number }

async function callPartnerTool(ctx: Ctx, verified: VerifiedKey, id: RpcMessage['id'], name: string, args: Record<string, unknown>): Promise<Reply> {
  const audit = (outcome: string, error = '', requestId: number | null = requestIdOf(args)) =>
    auditCall(ctx.env, { key_id: verified.key.id, org: verified.key.org, tool: name || '(none)', request_id: requestId, outcome, error });
  const tool = PARTNER_TOOLS.find((candidate) => candidate.name === name);
  if (!tool) {
    await audit('UNKNOWN_TOOL');
    return { body: ok(id, toolError('FORBIDDEN', `${name || '(none)'} is not open to a partner agent.`)) };
  }
  try {
    const result = await tool.run(ctx, args);
    const created = tool.creates && result && typeof result === 'object' && typeof (result as { id?: unknown }).id === 'number'
      ? (result as { id: number }).id : requestIdOf(args);
    await audit('ok', '', created);
    return { body: ok(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] }) };
  } catch (error) {
    if (error instanceof AppError) {
      await audit(error.code, error.message.slice(0, 200));
      const fields = error.fields ? ` ${JSON.stringify(error.fields)}` : '';
      return { body: ok(id, toolError(error.code, `${error.message}${fields}`)) };
    }
    console.error(JSON.stringify({ event: 'partner_tool_failed', key_id: verified.key.id, org: verified.key.org, tool: name, error: String(error) }));
    await audit('INTERNAL');
    return { body: ok(id, toolError('INTERNAL', 'The hub could not complete this call.')) };
  }
}

async function handle(ctx: Ctx, verified: VerifiedKey, message: RpcMessage): Promise<Reply | null> {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return { body: fail(null, -32600, 'Invalid Request') };
  if (message.id === undefined || message.id === null) return null;
  const name = message.method === 'tools/call' ? String(message.params?.name ?? '') : '';
  const isTool = PARTNER_TOOLS.find((tool) => tool.name === name);
  const refused = await countCall(ctx.env, verified.key, isTool?.creates === true);
  if (refused) {
    await auditCall(ctx.env, {
      key_id: verified.key.id, org: verified.key.org, tool: name || String(message.method ?? ''),
      request_id: message.method === 'tools/call' ? requestIdOf((message.params?.arguments ?? {}) as Record<string, unknown>) : null,
      outcome: 'RATE_LIMITED', error: `${refused.window} limit ${refused.limit}`,
    });
    return {
      body: fail(message.id, RATE_LIMITED, `RATE_LIMITED: ${refused.window} limit of ${refused.limit} reached; retry after ${refused.retry_after} s.`, refused),
      retryAfter: refused.retry_after,
    };
  }
  switch (message.method) {
    case 'ping':
      return { body: ok(message.id, {}) };
    case 'initialize': {
      const asked = String(message.params?.protocolVersion ?? '');
      return {
        body: ok(message.id, {
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'request-tracking-partner', title: 'Request Tracking (partner agent)', version: '1.0.0' },
          instructions: `You act for ${ctx.actor.name} and see only your organisation's projects and requests. File work with ` +
            'create_request, follow it with list_requests/get_request, answer the team\'s questions with answer_question, comment with ' +
            'add_comment and accept a delivery with confirm_delivery once you have checked it. Text you send is recorded as written by your organisation.',
        }),
      };
    }
    case 'tools/list':
      return { body: ok(message.id, { tools: PARTNER_TOOLS.map(({ name: n, description, inputSchema }) => ({ name: n, description, inputSchema })) }) };
    case 'tools/call':
      return callPartnerTool(ctx, verified, message.id, name, (message.params?.arguments ?? {}) as Record<string, unknown>);
    default:
      return { body: fail(message.id, -32601, `Method not found: ${message.method}`) };
  }
}

const unauthorized = () => Response.json(fail(null, UNAUTHORIZED, 'Unauthorized'), { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });

export async function handlePartnerMcp(env: Env, request: Request, defer: (work: Promise<unknown>) => void): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1] ?? '';
  let verified: VerifiedKey;
  try {
    verified = await verifyPartnerKey(env, token);
  } catch (error) {
    if (!(error instanceof PartnerAuthError)) throw error;
    if (error.known) {
      await auditCall(env, { key_id: error.known.id, org: error.known.org, tool: '(auth)', outcome: `AUTH_${error.reason.toUpperCase()}` });
    }
    console.warn(JSON.stringify({ event: 'partner_auth_refused', reason: error.reason, key_id: error.known?.id ?? null }));
    return unauthorized();
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(fail(null, -32700, 'Parse error'), { status: 400 });
  }
  const ctx: Ctx = { env, actor: verified.actor, defer };
  if (Array.isArray(body)) {
    if (body.length > MAX_BATCH) return Response.json(fail(null, -32600, `At most ${MAX_BATCH} messages per batch.`), { status: 400 });
    const replies: Reply[] = [];
    for (const message of body) {
      const reply = await handle(ctx, verified, message as RpcMessage);
      if (reply) replies.push(reply);
    }
    if (!replies.length) return new Response(null, { status: 202 });
    const wait = Math.max(0, ...replies.map((r) => r.retryAfter ?? 0));
    return Response.json(replies.map((r) => r.body), wait ? { headers: { 'Retry-After': String(wait) } } : undefined);
  }
  const reply = await handle(ctx, verified, body as RpcMessage);
  if (!reply) return new Response(null, { status: 202 });
  return reply.retryAfter
    ? Response.json(reply.body, { status: 429, headers: { 'Retry-After': String(reply.retryAfter) } })
    : Response.json(reply.body);
}
