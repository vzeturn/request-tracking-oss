import { beforeEach, describe, expect, it } from 'vitest';
import { apiKeys, failoverFetch, setKeyRandom, FALLBACK_REASON_HEADER, GATEWAY_MAX_MEDIA_BYTES, HARD_REST_MS, inlineMediaBytes, isUsageLimit, KEY_SLOT_HEADER, keyOrder, onKeyServed, RATE_REST_MS, resetKeyRest, type ApiKey } from '../src/ai/client';
import { STRUCTURED_TOOL, upgradeModel } from '../src/ai/gatewayStructured';
import { usageOf, type RawUsage } from '../src/ai/usage';
import type { Env } from '../src/env';

const ks = (...names: string[]): ApiKey[] => names.map((key, i) => ({ slot: i + 1, key }));

function recorder(answers: Record<string, Response | (() => Response)>): { fetch: typeof fetch; used: string[] } {
  const used: string[] = [];
  const fn = (async (_url: string, init: RequestInit) => {
    const key = new Headers(init.headers).get('x-api-key') ?? '';
    used.push(key);
    const answer = answers[key];
    return typeof answer === 'function' ? answer() : (answer ?? new Response('{}'));
  }) as unknown as typeof fetch;
  return { fetch: fn, used };
}

describe('two API keys, two lanes (RT-0575)', () => {
  beforeEach(() => { resetKeyRest(); setKeyRandom(() => 0.999); });

  it('reads only the keys that are set', () => {
    const names = (env: object): string[] => apiKeys(env as unknown as Env).map((k) => k.key);
    expect(names({ ANTHROPIC_API_KEY: 'k1' })).toEqual(['k1']);
    expect(names({ ANTHROPIC_API_KEY: 'k1', ANTHROPIC_API_KEY_2: 'k2' })).toEqual(['k1', 'k2']);
    expect(names({ ANTHROPIC_API_KEY_2: 'k2' })).toEqual(['k2']);
    expect(apiKeys({ ANTHROPIC_API_KEY: 'k1', ANTHROPIC_API_KEY_3: 'k3', ANTHROPIC_BASE_URL_3: 'https://gw.example/anthropic/' } as unknown as Env))
      .toEqual([{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example/anthropic' }]);
  });

  it('direct keys are shuffled per call; the lane no longer picks the first key', async () => {
    expect(keyOrder(2, 'main', 0)).toEqual([0, 1]);
    expect(keyOrder(2, 'background', 0)).toEqual([1, 0]);
    expect(keyOrder(1, 'background', 0)).toEqual([0]);
    const r = recorder({});
    await failoverFetch(ks('k1', 'k2'), 'background', r.fetch)('https://api', { headers: { 'x-api-key': 'k1' } });
    expect(r.used).toEqual(['k1']);
    setKeyRandom(() => 0);
    const r2 = recorder({});
    await failoverFetch(ks('k1', 'k2'), 'main', r2.fetch)('https://api', {});
    expect(r2.used).toEqual(['k2']);
  });

  it('a refused key hands the call to the other and rests', async () => {
    const r = recorder({ k1: () => new Response('limit', { status: 429, headers: { 'retry-after': '30' } }) });
    const answer = await failoverFetch(ks('k1', 'k2'), 'main', r.fetch)('https://api', {});
    expect(answer.status).toBe(200);
    expect(r.used).toEqual(['k1', 'k2']);
    // Key 1 rests 30 s: the next main call goes straight to key 2.
    await failoverFetch(ks('k1', 'k2'), 'main', r.fetch)('https://api', {});
    expect(r.used).toEqual(['k1', 'k2', 'k2']);
    expect(RATE_REST_MS).toBeGreaterThan(0);
  });

  it('an empty credit balance or a revoked key fails over; a bad request or an overload does not', async () => {
    const credit = recorder({ k1: () => new Response('{"error":{"message":"Your credit balance is too low"}}', { status: 400 }) });
    expect((await failoverFetch(ks('k1', 'k2'), 'main', credit.fetch)('https://api', {})).status).toBe(200);
    resetKeyRest();
    const revoked = recorder({ k1: () => new Response('no', { status: 401 }) });
    expect((await failoverFetch(ks('k1', 'k2'), 'main', revoked.fetch)('https://api', {})).status).toBe(200);
    resetKeyRest();
    const bad = recorder({ k1: () => new Response('{"error":{"message":"max_tokens too large"}}', { status: 400 }) });
    expect((await failoverFetch(ks('k1', 'k2'), 'main', bad.fetch)('https://api', {})).status).toBe(400);
    expect(bad.used).toEqual(['k1']);
    const busy = recorder({ k1: () => new Response('overloaded', { status: 529 }) });
    expect((await failoverFetch(ks('k1', 'k2'), 'main', busy.fetch)('https://api', {})).status).toBe(529);
    expect(HARD_REST_MS).toBe(3600_000);
  });

  it('key 3 behind a gateway: key 2 off, background starts on key 3, calls go to the gateway with a Bearer token', async () => {
    expect(keyOrder(3, 'background', 0)).toEqual([2, 0, 1]);
    const seen: Array<{ url: string; auth: string | null; key: string | null }> = [];
    const base = (async (url: string, init: RequestInit) => {
      const h = new Headers(init.headers);
      seen.push({ url, auth: h.get('authorization'), key: h.get('x-api-key') });
      if (url.startsWith('https://gw')) expect(h.get('x-claude-code-session-id')).toMatch(/^[0-9a-f-]{36}$/);
      return new Response('{}');
    }) as unknown as typeof fetch;
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example/anthropic' }];
    await failoverFetch(keys, 'background', base)('https://api.anthropic.com/v1/messages?beta=true', { headers: { authorization: 'Bearer x' } });
    await failoverFetch(keys, 'main', base)('https://api.anthropic.com/v1/messages', { headers: { authorization: 'Bearer x' } });
    expect(seen).toEqual([
      { url: 'https://gw.example/anthropic/v1/messages?beta=true', auth: 'Bearer k3', key: 'k3' },
      { url: 'https://gw.example/anthropic/v1/messages', auth: 'Bearer k3', key: 'k3' },
    ]);
  });

  it('without preferGateway a structured call skips the gateway key (Kiro ignores output_config and answers prose)', async () => {
    const r = recorder({});
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
    const structured = JSON.stringify({ model: 'm', output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } });
    await failoverFetch(keys, 'background', r.fetch)('https://api/v1/messages', { method: 'POST', body: structured });
    expect(r.used).toEqual(['k1']);
    await failoverFetch([keys[1]!], 'background', r.fetch)('https://api/v1/messages', { method: 'POST', body: structured });
    expect(r.used).toEqual(['k1', 'k3']);
  });

  it('a haiku call is answered by sonnet on the gateway only; direct keys keep the model', async () => {
    const seen: string[] = [];
    const base = (async (url: string, init: RequestInit) => { seen.push(`${url} ${String((JSON.parse(String(init.body)) as { model: string }).model)}`); return new Response('{"content":[],"usage":{}}', { headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch;
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
    const body = JSON.stringify({ model: 'claude-haiku-5-5', messages: [] });
    await failoverFetch(keys, 'background', base, {}, true)('https://api/v1/messages', { method: 'POST', body });
    await failoverFetch([keys[0]!], 'background', base)('https://api/v1/messages', { method: 'POST', body });
    expect(seen).toEqual(['https://gw.example/v1/messages claude-sonnet-5-5', 'https://api/v1/messages claude-haiku-5-5']);
    expect(upgradeModel('not json')).toBe('not json');
    expect(upgradeModel('{"model":"claude-opus-5-5"}')).toBe('{"model":"claude-opus-5-5"}');
  });

  it('a json_schema call reaches the gateway as a forced tool call and comes back as JSON text', async () => {
    const sent: string[] = [];
    const base = (async (url: string, init: RequestInit) => {
      sent.push(`${url} ${String(init.body)}`);
      return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 't', name: STRUCTURED_TOOL, input: { a: 1 } }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
    const body = JSON.stringify({ model: 'm', output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } });
    const answer = await failoverFetch(keys, 'main', base, {}, true)('https://api/v1/messages', { method: 'POST', body });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('https://gw.example/v1/messages');
    expect(sent[0]).not.toContain('output_config');
    expect(sent[0]).toContain(STRUCTURED_TOOL);
    const json = await answer.json() as { content: Array<{ type: string; text?: string }>; stop_reason: string; usage: { rt_key_slot: number } };
    expect(json.content).toEqual([{ type: 'text', text: '{"a":1}' }]);
    expect(json.stop_reason).toBe('end_turn');
    expect(json.usage.rt_key_slot).toBe(3);
  });

  it('a gateway answer without a complete tool call hands the structured call to the direct key', async () => {
    const r = recorder({ k3: () => new Response('{"content":[{"type":"text","text":"prose"}],"stop_reason":"end_turn"}', { headers: { 'content-type': 'application/json' } }) });
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
    const body = JSON.stringify({ model: 'm', output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } });
    await failoverFetch(keys, 'main', r.fetch, {}, true)('https://api/v1/messages', { method: 'POST', body });
    expect(r.used).toEqual(['k3', 'k1']);
  });

  it('a structured call the gateway cannot carry (streaming, forced own tool) uses the direct keys only; a gateway-only hub still sends it', async () => {
    const r = recorder({});
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
    const schema = { type: 'json_schema', schema: { type: 'object' } };
    const forcedOwn = JSON.stringify({ model: 'm', tools: [{ name: 'x' }], tool_choice: { type: 'tool', name: 'x' }, output_config: { format: schema } });
    await failoverFetch(keys, 'background', r.fetch, {}, true)('https://api/v1/messages', { method: 'POST', body: forcedOwn });
    expect(r.used).toEqual(['k1']);
    await failoverFetch([keys[1]!], 'background', r.fetch, {}, true)('https://api/v1/messages', { method: 'POST', body: forcedOwn });
    expect(r.used).toEqual(['k1', 'k3']);
  });

  it('an agent-loop call with own tools goes to the gateway with the stand-in beside them (RT-1182)', async () => {
    const sent: string[] = [];
    const answers = [
      { content: [{ type: 'tool_use', id: 'a', name: 'read_x', input: {} }], stop_reason: 'tool_use' },
      { content: [{ type: 'tool_use', id: 'b', name: STRUCTURED_TOOL, input: { done: true } }], stop_reason: 'tool_use' },
      { content: [{ type: 'tool_use', id: 'c', name: 'read_x', input: {} }, { type: 'tool_use', id: 'd', name: STRUCTURED_TOOL, input: { early: 1 } }], stop_reason: 'tool_use' },
    ];
    const base = (async (_url: string, init: RequestInit) => { sent.push(String(init.body)); return new Response(JSON.stringify({ ...answers[sent.length - 1]!, usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch;
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
    const body = JSON.stringify({ model: 'm', tools: [{ name: 'read_x' }], tool_choice: { type: 'auto' }, output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } });
    const call = async () => (await failoverFetch(keys, 'background', base, {}, true)('https://api/v1/messages', { method: 'POST', body })).json() as Promise<{ content: Array<{ type: string; name?: string; text?: string }>; stop_reason: string; usage: { rt_key_slot: number } }>;
    const first = await call();
    const sentBody = JSON.parse(sent[0]!) as { tools: Array<{ name: string }>; tool_choice: { type: string }; output_config?: unknown };
    expect(sentBody.tools.map((t) => t.name)).toEqual(['read_x', STRUCTURED_TOOL]);
    expect(sentBody.tool_choice).toEqual({ type: 'any' });
    expect(sentBody.output_config).toBeUndefined();
    expect(first.content.map((b) => b.name)).toEqual(['read_x']);
    expect(first.stop_reason).toBe('tool_use');
    expect(first.usage.rt_key_slot).toBe(3);
    expect((await call()).content).toEqual([{ type: 'text', text: '{"done":true}' }]);
    const mixed = await call();
    expect(mixed.content.map((b) => b.name)).toEqual(['read_x']);
    expect(mixed.stop_reason).toBe('tool_use');
  });

  it('with keys 1, 2 and 3 a call starts on the gateway; once it rests, a background one starts on key 2, a main one on key 1', async () => {
    const r = recorder({ k3: () => new Response('credit', { status: 402 }) });
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 2, key: 'k2' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
    const plain = JSON.stringify({ model: 'm' });
    await failoverFetch(keys, 'background', r.fetch, {}, true)('https://api/v1/messages', { method: 'POST', body: plain });
    expect(r.used).toEqual(['k3', 'k1']);
    setKeyRandom(() => 0);
    await failoverFetch(keys, 'main', r.fetch, {}, true)('https://api/v1/messages', { method: 'POST', body: plain });
    expect(r.used).toEqual(['k3', 'k1', 'k2']);
  });

  it('a gateway key that fails its own way hands the call to a direct key without resting', async () => {
    const urls: string[] = [];
    const base = (async (url: string) => {
      urls.push(url);
      return url.startsWith('https://gw') ? new Response('{"error":{"message":"model not found"}}', { status: 400 }) : new Response('{}');
    }) as unknown as typeof fetch;
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
    expect((await failoverFetch(keys, 'background', base)('https://api.anthropic.com/v1/messages', {})).status).toBe(200);
    expect((await failoverFetch(keys, 'background', base)('https://api.anthropic.com/v1/messages', {})).status).toBe(200);
    expect(urls).toEqual(['https://gw.example/v1/messages', 'https://api.anthropic.com/v1/messages', 'https://gw.example/v1/messages', 'https://api.anthropic.com/v1/messages']);
  });

  it('with the KIRO_PROXY binding, key 3 travels only through it (no public URL)', async () => {
    const calls: string[] = [];
    const via = { fetch: async (url: string) => { calls.push(url); return new Response('{}'); } } as unknown as Fetcher;
    const keys = apiKeys({ ANTHROPIC_API_KEY: 'k1', ANTHROPIC_API_KEY_3: 'k3', ANTHROPIC_BASE_URL_3: 'https://public.example', KIRO_PROXY: via } as unknown as Env);
    expect(keys[1]).toMatchObject({ slot: 3, baseUrl: 'http://kiro-proxy.internal' });
    const direct: string[] = [];
    const base = (async (url: string) => { direct.push(url); return new Response('{}'); }) as unknown as typeof fetch;
    await failoverFetch(keys, 'background', base)('https://api.anthropic.com/v1/messages', {});
    expect(calls).toEqual(['http://kiro-proxy.internal/v1/messages']);
    expect(direct).toEqual([]);
  });

  it('when both keys refuse, the last answer comes back for the SDK to handle', async () => {
    const r = recorder({ k1: () => new Response('a', { status: 429 }), k2: () => new Response('b', { status: 429 }) });
    const answer = await failoverFetch(ks('k1', 'k2'), 'main', r.fetch)('https://api', {});
    expect(answer.status).toBe(429);
    expect(await answer.text()).toBe('b');
  });
});

describe('a gateway that throws or a call too heavy for it (RT-1512)', () => {
  beforeEach(() => { resetKeyRest(); setKeyRandom(() => 0.999); });
  const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
  const picture = (chars: number): string => JSON.stringify({
    model: 'claude-sonnet-5-5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(chars) } }] }],
  });

  it('a thrown gateway call (proxy down) is answered by the direct key, and the gateway rests', async () => {
    const urls: string[] = [];
    const base = (async (url: string) => {
      urls.push(url);
      if (url.startsWith('https://gw')) throw new TypeError('Network connection lost.');
      return new Response('{"usage":{}}', { headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const first = await failoverFetch(keys, 'background', base, {}, true)('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}' });
    expect(first.status).toBe(200);
    expect(first.headers.get(KEY_SLOT_HEADER)).toBe('1');
    expect(first.headers.get(FALLBACK_REASON_HEADER)).toBe('gateway_unreachable');
    await failoverFetch(keys, 'background', base, {}, true)('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}' });
    expect(urls).toEqual(['https://gw.example/v1/messages', 'https://api.anthropic.com/v1/messages', 'https://api.anthropic.com/v1/messages']);
  });

  it('the last key throwing, or the caller aborting, rethrows for the SDK', async () => {
    const boom = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    await expect(failoverFetch(keys, 'main', boom)('https://api/v1/messages', {})).rejects.toThrow('fetch failed');
    resetKeyRest();
    const controller = new AbortController();
    controller.abort();
    const used: string[] = [];
    const aborting = (async (url: string) => { used.push(url); throw new DOMException('aborted', 'AbortError'); }) as unknown as typeof fetch;
    await expect(failoverFetch(keys, 'background', aborting, {}, true)('https://api/v1/messages', { signal: controller.signal })).rejects.toThrow('aborted');
    expect(used).toEqual(['https://gw.example/v1/messages']);
  });

  it('counts the base64 bytes of inline pictures and documents', () => {
    expect(inlineMediaBytes(picture(1234))).toBe(1234);
    expect(inlineMediaBytes('{"messages":[]}')).toBe(0);
    expect(inlineMediaBytes('not json "base64"')).toBe(0);
  });

  it('a call with more picture bytes than the cap skips the gateway; a gateway-only hub still sends it', async () => {
    const urls: string[] = [];
    const base = (async (url: string) => { urls.push(url); return new Response('{"usage":{}}', { headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch;
    const heavy = await failoverFetch(keys, 'background', base, {}, true)('https://api.anthropic.com/v1/messages', { method: 'POST', body: picture(GATEWAY_MAX_MEDIA_BYTES + 1) });
    expect(heavy.headers.get(FALLBACK_REASON_HEADER)).toBe('gateway_media_cap');
    await failoverFetch(keys, 'background', base, {}, true)('https://api.anthropic.com/v1/messages', { method: 'POST', body: picture(1000) });
    await failoverFetch([keys[1]!], 'background', base, {}, true)('https://api.anthropic.com/v1/messages', { method: 'POST', body: picture(GATEWAY_MAX_MEDIA_BYTES + 1) });
    expect(urls).toEqual(['https://api.anthropic.com/v1/messages', 'https://gw.example/v1/messages', 'https://gw.example/v1/messages']);
  });
});

describe('AI budget from the keys that are set (RT-0575)', () => {
  it('sums the monthly credit of the set keys; week and day get headroom over the average', async () => {
    const { dailyCap, weeklyCap, monthlyAiCap } = await import('../src/services/aiusage');
    const one = { ANTHROPIC_API_KEY: 'k1' } as unknown as Env;
    expect([monthlyAiCap(one), weeklyCap(one), dailyCap(one)]).toEqual([200, 70, 14]);
    const withKey3 = { ANTHROPIC_API_KEY: 'k1', ANTHROPIC_API_KEY_3: 'k3' } as unknown as Env;
    expect([monthlyAiCap(withKey3), weeklyCap(withKey3), dailyCap(withKey3)]).toEqual([400, 140, 27]);
    const all = { ANTHROPIC_API_KEY: 'k1', ANTHROPIC_API_KEY_2: 'k2', ANTHROPIC_API_KEY_3: 'k3', AI_KEY_USD_3: '250' } as unknown as Env;
    expect([monthlyAiCap(all), weeklyCap(all), dailyCap(all)]).toEqual([550, 193, 37]);
    expect(dailyCap({ ...withKey3, AI_DAILY_USD: '40' } as unknown as Env)).toBe(40);
  });
});

describe('per-key cycles and failover (RT-0701)', () => {
  beforeEach(() => { resetKeyRest(); setKeyRandom(() => 0.999); });
  const json = (body: object): Response => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

  it('marks the slot that served the call on the answer and in usage', async () => {
    const r = recorder({ k1: () => new Response('{"error":{"message":"Your credit balance is too low"}}', { status: 400 }), k2: () => json({ usage: { input_tokens: 1, output_tokens: 2 } }) });
    const served: number[] = [];
    onKeyServed((slot) => served.push(slot));
    const answer = await failoverFetch(ks('k1', 'k2'), 'main', r.fetch)('https://api', {});
    onKeyServed(null);
    expect(answer.headers.get(KEY_SLOT_HEADER)).toBe('2');
    const body = await answer.json() as { usage: RawUsage };
    expect(body.usage.rt_key_slot).toBe(2);
    expect(usageOf('claude-haiku-5-5', body.usage).keySlot).toBe(2);
    expect(served).toEqual([2]);
  });

  it('records why a call left its preferred key (RT-1182)', async () => {
    const base = (async (url: string) => (url.startsWith('https://gw')
      ? new Response('{"error":{"message":"model not found"}}', { status: 400 })
      : json({ usage: { input_tokens: 1, output_tokens: 2 } }))) as unknown as typeof fetch;
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 3, key: 'k3', baseUrl: 'https://gw.example' }];
    const fell = await failoverFetch(keys, 'background', base, {}, true)('https://api.anthropic.com/v1/messages', {});
    const body = await fell.json() as { usage: RawUsage };
    expect(body.usage.rt_fallback_reason).toBe('gateway_400');
    expect(usageOf('claude-haiku-5-5', body.usage).fallbackReason).toBe('gateway_400');
    const plain = await failoverFetch(ks('k1'), 'main', recorder({ k1: () => json({ usage: { input_tokens: 1, output_tokens: 2 } }) }).fetch)('https://api', {});
    expect(((await plain.json()) as { usage: RawUsage }).usage.rt_fallback_reason).toBeUndefined();
  });

  it('a usage-limit refusal rests the key until its reset and the call goes to the next key', async () => {
    const limit = '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits."}}';
    const reset = Date.now() + 5 * 86_400_000;
    const hooks = { resetAt: () => reset };
    for (const status of [400, 429, 402]) {
      resetKeyRest();
      const r = recorder({ k1: () => new Response(limit, { status }) });
      expect((await failoverFetch(ks('k1', 'k2'), 'main', r.fetch, hooks)('https://api', {})).status).toBe(200);
      await failoverFetch(ks('k1', 'k2'), 'main', r.fetch, hooks)('https://api', {});
      expect(r.used).toEqual(['k1', 'k2', 'k2']);
    }
    expect(await isUsageLimit(new Response('slow down', { status: 429 }))).toBe(false);
    expect(await isUsageLimit(new Response('{"error":{"message":"max_tokens too large"}}', { status: 400 }))).toBe(false);
  });

  it('a key whose cycle is spent is skipped before any call; when all are spent the call still goes out', async () => {
    const r = recorder({});
    const until = Date.now() + 86_400_000;
    await failoverFetch(ks('k1', 'k2'), 'main', r.fetch, { exhausted: async () => new Map([[1, until]]) })('https://api', {});
    expect(r.used).toEqual(['k2']);
    resetKeyRest();
    await failoverFetch(ks('k1', 'k2'), 'main', r.fetch, { exhausted: async () => new Map([[1, until], [2, until]]) })('https://api', {});
    expect(r.used).toEqual(['k2', 'k1']);
  });

  it('a failing budget read never stops the call', async () => {
    const r = recorder({});
    const answer = await failoverFetch(ks('k1'), 'main', r.fetch, { exhausted: async () => { throw new Error('db down'); } })('https://api', {});
    expect(answer.status).toBe(200);
    expect(r.used).toEqual(['k1']);
  });
});
