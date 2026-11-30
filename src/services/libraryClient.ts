import { AppError } from '../env';
import { redact } from './evidence';
import type { OpsChannel } from './opsChannel';
import { viaBinding } from './opsTransport';

/**
 * The hub calling a project's ops MCP directly (ADR 0039): one `tools/call` over Streamable HTTP, no AI in between.
 * Errors always come back as an AppError the page can show; a failure is never turned into an empty answer.
 */

export const LIBRARY_TIMEOUT_MS = 8_000;
const PROTOCOL = '2025-06-18';

export interface LibraryClient {
  /** Calls one tool and returns its JSON result. Throws AppError on any failure. */
  call(channel: OpsChannel, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const unreachable = (detail: string) =>
  new AppError(502, 'PROJECT_UNREACHABLE', `Không kết nối được bảng quản trị của dự án (${detail}). Thử lại sau ít phút.`);
const timeout = () => new AppError(504, 'PROJECT_TIMEOUT', 'Bảng quản trị của dự án không trả lời kịp. Thử lại sau ít phút.');
const badAnswer = () => new AppError(502, 'PROJECT_BAD_ANSWER', 'Bảng quản trị của dự án trả lời không đúng định dạng.');

/** A JSON-RPC answer from either a JSON body or an SSE stream (the last `data:` line that carries our id). */
function rpcAnswer(text: string, contentType: string, id: number): Record<string, unknown> | null {
  const candidates = contentType.includes('text/event-stream')
    ? text.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim())
    : [text];
  for (const raw of candidates.reverse()) {
    try {
      const value = JSON.parse(raw) as Record<string, unknown>;
      if (value && typeof value === 'object' && value.id === id) return value;
    } catch {
      // Not JSON (keep-alive or another frame): the next candidate may be ours.
    }
  }
  return null;
}

/** The tool's own JSON: structuredContent when given, else the first text block parsed as JSON. */
export function toolPayload(result: Record<string, unknown>): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent as Record<string, unknown>;
  const blocks = Array.isArray(result.content) ? result.content as Array<Record<string, unknown>> : [];
  const text = blocks.find((block) => block.type === 'text' && typeof block.text === 'string')?.text as string | undefined;
  if (text === undefined) throw badAnswer();
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Falls through to the same error as a non-object answer.
  }
  throw badAnswer();
}

/** Error text a project sent with isError: kept short and with anything key-shaped masked. */
const errorText = (result: Record<string, unknown>, secrets: readonly string[]): string => {
  const blocks = Array.isArray(result.content) ? result.content as Array<Record<string, unknown>> : [];
  const text = blocks.map((block) => (typeof block.text === 'string' ? block.text : '')).join(' ').trim();
  return redact(text, secrets).slice(0, 300);
};

function refusalOf(result: Record<string, unknown>): Record<string, unknown> | null {
  try {
    const payload = toolPayload(result);
    return payload.ok === false && typeof payload.code === 'string' ? payload : null;
  } catch {
    return null; // Plain error text: reported as a project error by the caller.
  }
}

export const httpLibraryClient: LibraryClient = {
  async call(channel, tool, args) {
    const signal = AbortSignal.timeout(LIBRARY_TIMEOUT_MS);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${channel.token}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL,
    };
    // Through the project's binding when it has one (RT-0607); otherwise plain fetch, as before.
    const send = viaBinding(channel.transport) ? channel.transport.fetch : fetch;
    const post = async (body: unknown): Promise<Response> => {
      try {
        return await send(channel.mcpUrl, { method: 'POST', headers, body: JSON.stringify(body), signal });
      } catch (error) {
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw timeout();
        console.error(JSON.stringify({ event: 'library_call_failed', project: channel.projectId, tool, error: redact(String(error), [channel.token]) }));
        throw unreachable('mạng');
      }
    };
    const init = await post({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'rt-hub-library', version: '1' } },
    });
    if (!init.ok) {
      console.error(JSON.stringify({ event: 'library_call_failed', project: channel.projectId, tool, step: 'initialize', status: init.status }));
      throw unreachable(`mã ${init.status}`);
    }
    await init.text();
    const session = init.headers.get('Mcp-Session-Id');
    if (session) headers['Mcp-Session-Id'] = session;
    const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await note.text();
    const response = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } });
    const text = await response.text();
    if (!response.ok) {
      console.error(JSON.stringify({ event: 'library_call_failed', project: channel.projectId, tool, step: 'tools/call', status: response.status }));
      throw unreachable(`mã ${response.status}`);
    }
    const answer = rpcAnswer(text, response.headers.get('Content-Type') ?? '', 2);
    if (!answer) throw badAnswer();
    if (answer.error) {
      const message = redact(String((answer.error as { message?: unknown }).message ?? ''), [channel.token]).slice(0, 300);
      console.error(JSON.stringify({ event: 'library_call_failed', project: channel.projectId, tool, step: 'rpc_error', message }));
      throw new AppError(502, 'PROJECT_ERROR', `Bảng quản trị của dự án báo lỗi: ${message || 'không rõ'}.`);
    }
    const result = (answer.result ?? {}) as Record<string, unknown>;
    if (result.isError) {
      // A contract refusal ({ok:false, code}) may come flagged as an error; it is an answer, not a failure.
      const refusal = refusalOf(result);
      if (refusal) return refusal;
      const message = errorText(result, [channel.token]);
      console.error(JSON.stringify({ event: 'library_call_failed', project: channel.projectId, tool, step: 'tool_error', message }));
      throw new AppError(502, 'PROJECT_ERROR', `Bảng quản trị của dự án báo lỗi: ${message || 'không rõ'}.`);
    }
    return toolPayload(result);
  },
};
