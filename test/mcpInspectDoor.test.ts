import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { testEnv } from './d1';

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };

type Fetcher = { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> };
const call = (env: unknown, path: string, bearer: string) =>
  (worker as Fetcher).fetch(new Request(`https://rt.test${path}`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }), env, exec);

describe('/mcp/inspect with the Access gate enforced (RT-0781)', () => {
  const env = () => testEnv({ MCP_ACCESS_AUD: 'aud', MCP_ACCESS_ENFORCE: 'mcp,inspect,partner', RT_INSPECT_TOKEN: 'inspect-secret' });

  it('refuses a Bearer alone from the Internet with 403 ACCESS_REQUIRED', async () => {
    const res = await call(env(), '/mcp/inspect', 'inspect-secret');
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('ACCESS_REQUIRED');
  });
  it('refuses /mcp/partner with a Bearer alone', async () => {
    expect((await call(env(), '/mcp/partner', 'x')).status).toBe(403);
  });
});
