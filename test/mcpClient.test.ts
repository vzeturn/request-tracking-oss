import { describe, expect, it } from 'vitest';
import { McpSession } from '../src/services/mcpClient';

describe('McpSession', () => {
  it('calls the fetcher unbound, as Workers fetch requires', async () => {
    const fetcher = function (this: unknown) {
      if (this !== undefined) throw new TypeError('Illegal invocation');
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
        headers: { 'content-type': 'application/json' },
      }));
    } as unknown as typeof fetch;
    await expect(new McpSession('https://x.test/mcp', 't', fetcher).open()).resolves.toBeUndefined();
  });
});
