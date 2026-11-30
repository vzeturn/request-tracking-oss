/**
 * A minimal MCP client over Streamable HTTP (RT-0484): enough for the hub to read a project's console itself
 * (initialize, tools/list, tools/call) without a model in the loop. Answers may come as JSON or as an SSE stream.
 */

export interface McpTool { name: string; description?: string; inputSchema?: { type?: string; required?: string[]; [key: string]: unknown } }
export interface McpCallResult { text: string; isError: boolean }

const PROTOCOL = '2025-06-18';

export class McpSession {
  private sessionId = '';
  private nextId = 1;

  constructor(private readonly url: string, private readonly token: string, private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs = 20_000) {}

  private async post(body: Record<string, unknown>): Promise<unknown> {
    const headers: Record<string, string> = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`, 'mcp-protocol-version': PROTOCOL,
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    // Called unbound: Workers' fetch throws "Illegal invocation" when `this` is the session object.
    const send = this.fetcher;
    const response = await send(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;
    if (!('id' in body)) return null;
    if (!response.ok) throw new Error(`MCP ${String(body.method)} answered HTTP ${response.status}`);
    const raw = await response.text();
    const message = (response.headers.get('content-type') ?? '').includes('text/event-stream') ? fromSse(raw, body.id) : JSON.parse(raw);
    const reply = message as { result?: unknown; error?: { message?: string } } | null;
    if (!reply) throw new Error(`MCP ${String(body.method)} sent no answer`);
    if (reply.error) throw new Error(`MCP ${String(body.method)}: ${reply.error.message ?? 'error'}`);
    return reply.result;
  }

  private request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.post({ jsonrpc: '2.0', id: this.nextId++, method, params });
  }

  async open(): Promise<void> {
    await this.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'rt-hub-signals', version: '1' } });
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async tools(): Promise<McpTool[]> {
    const result = (await this.request('tools/list')) as { tools?: McpTool[] } | null;
    return result?.tools ?? [];
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<McpCallResult> {
    const result = (await this.request('tools/call', { name, arguments: args })) as
      { content?: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: unknown } | null;
    const text = (result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n')
      || (result?.structuredContent ? JSON.stringify(result.structuredContent) : '');
    return { text, isError: result?.isError === true };
  }
}

/** The JSON-RPC message answering `id` in an SSE body. */
export function fromSse(raw: string, id: unknown): unknown {
  for (const event of raw.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data) continue;
    try {
      const message = JSON.parse(data) as { id?: unknown };
      if (message.id === id) return message;
    } catch {
      continue; // a keep-alive or partial event; the answer is in another one
    }
  }
  return null;
}
