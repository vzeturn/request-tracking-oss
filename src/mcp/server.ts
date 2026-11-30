import type { Actor, Env } from '../env';
import type { Ctx } from '../services/context';
import { INSTRUCTIONS, TOOLS, callTool } from './tools';

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const AGENT: Actor = { kind: 'agent', id: 'agent:imac', name: 'AI (iMac)', source: 'mcp' };

interface RpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

const ok = (id: RpcMessage['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });
const fail = (id: RpcMessage['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function handle(env: Env, ctx: Ctx, message: RpcMessage): Promise<unknown | null> {
  // Notifications carry no id and get no reply.
  if (message.id === undefined || message.id === null) return null;
  switch (message.method) {
    case 'initialize': {
      const asked = String(message.params?.protocolVersion ?? '');
      return ok(message.id, {
        protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'request-tracking', title: 'Request Tracking', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok(message.id, {});
    case 'tools/list':
      return ok(message.id, {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
    case 'tools/call': {
      const name = String(message.params?.name ?? '');
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      return ok(message.id, await callTool(env, ctx, name, args));
    }
    default:
      return fail(message.id, -32601, `Method not found: ${message.method}`);
  }
}

/**
 * MCP over Streamable HTTP, stateless: every POST carries one JSON-RPC message (or a batch) and gets a JSON
 * reply. No sessions and no server-initiated stream, so a plain Worker is enough.
 */
export async function handleMcp(env: Env, request: Request, defer: (work: Promise<unknown>) => void): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(fail(null, -32700, 'Parse error'), { status: 400 });
  }
  const ctx: Ctx = { env, actor: AGENT, defer };
  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map((message) => handle(env, ctx, message as RpcMessage)))).filter((r) => r !== null);
    return replies.length ? Response.json(replies) : new Response(null, { status: 202 });
  }
  const reply = await handle(env, ctx, body as RpcMessage);
  return reply === null ? new Response(null, { status: 202 }) : Response.json(reply);
}
