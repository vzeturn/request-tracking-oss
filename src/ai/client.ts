import Anthropic from '@anthropic-ai/sdk';
import type { Env } from '../env';
import { fromForcedTool, toForcedTool, upgradeModel } from './gatewayStructured';
import { exhaustedSlots } from './keyBudget';
import { isKeyFailure, pausedSlots, recordKeyOutcome } from './keyHealth';
import { keyResetDay, nextReset } from './keyCycle';

/**
 * The hub's Anthropic API keys (RT-0575): ANTHROPIC_API_KEY and, when set, ANTHROPIC_API_KEY_2. Work is split in two
 * lanes so neither key carries everything: the `main` lane (pre-review, intake, chat, ops agent, splitter) starts on
 * key 1, the `background` lane (acceptance check, self-improvement, health check, lessons, condensing, enrichment)
 * on key 2. A key that refuses a call (rate or usage limit, credit, revoked) is skipped for a while and the call is
 * sent with the other key at once, so one exhausted key never stops the hub's AI.
 *
 * Key 3 (ANTHROPIC_API_KEY_3, RT-0575 follow-up) is a third key that may sit behind an Anthropic-compatible gateway
 * (ANTHROPIC_BASE_URL_3): calls with it go to that base URL and carry the key both as x-api-key and as a Bearer token.
 * With the KIRO_PROXY binding (Workers VPC) key 3 goes only through that private tunnel; the proxy has no public URL.
 * Unset keys are simply absent. Routing since 2026-11-28 (owner): Kiro (the gateway key) is tried first for every call
 * it can serve; the Claude keys (slots 1, 2) are shuffled per call so they share the remaining load evenly, and take
 * over when Kiro is resting, spent, or the call is structured/heavy. `lane` only labels logs and `keyOrder` is legacy.
 */

export type KeyLane = 'main' | 'background';
/** `gateway`: the call prefers the gateway key (key 3) and structured answers reach it as forced tool calls; only for features whose golden-set score holds on it. */
export interface ClientOptions {
  timeoutMs: number; maxRetries: number; lane?: KeyLane; gateway?: boolean;
  /** Only these key slots may serve the calls (RT-1684: personal documents never go through the Kiro slot 3). */
  slots?: number[];
}

/** A refused key rests this long when the answer names no Retry-After (rate limit), or one hour (billing, auth). */
export const RATE_REST_MS = 60_000;
export const HARD_REST_MS = 3600_000;
const MAX_REST_MS = HARD_REST_MS;

/** Per-isolate memory of rested keys (index → until, epoch ms). A new isolate simply tries again. */
const resting = new Map<number, number>();
export const resetKeyRest = (): void => resting.clear();

/**
 * One configured key: its slot (1..3, as named in the secrets), the key, an optional gateway base URL and, for a
 * private gateway, the binding the call must travel through (the Kiro proxy has no public endpoint).
 */
export interface ApiKey { slot: number; key: string; baseUrl?: string; via?: Fetcher }

/** Base URL used with the private Kiro proxy binding; the host is only a label, the binding decides where it goes. */
const KIRO_PROXY_BASE = 'http://kiro-proxy.internal';

export function apiKeys(env: Env): ApiKey[] {
  const slots: Array<[number, string | undefined, string | undefined]> = [
    [1, env.ANTHROPIC_API_KEY, undefined],
    [2, env.ANTHROPIC_API_KEY_2, undefined],
    [3, env.ANTHROPIC_API_KEY_3, env.ANTHROPIC_BASE_URL_3],
  ];
  return slots
    .filter(([, key]) => Boolean(key && key.trim()))
    .map(([slot, key, base]) => {
      if (slot === 3 && env.KIRO_PROXY) return { slot, key: key!.trim(), baseUrl: KIRO_PROXY_BASE, via: env.KIRO_PROXY };
      return { slot, key: key!.trim(), ...(base && base.trim() ? { baseUrl: base.trim().replace(/\/+$/, '') } : {}) };
    });
}

export const hasApiKey = (env: Env): boolean => apiKeys(env).length > 0;

/** Key indexes in the order a lane tries them: its own first, rested keys last. */
export function keyOrder(count: number, lane: KeyLane, now: number): number[] {
  const order = Array.from({ length: count }, (_, i) => i);
  if (lane === 'background' && count > 1) order.unshift(order.pop()!);
  const awake = order.filter((i) => (resting.get(i) ?? 0) <= now);
  return [...awake, ...order.filter((i) => !awake.includes(i))];
}

/** How long a refusal rests the key, or 0 when the answer says nothing about the key (success, overload, bad input). */
async function restFor(response: Response): Promise<number> {
  if (response.status === 429) {
    const seconds = Number(response.headers.get('retry-after'));
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_REST_MS) : RATE_REST_MS;
  }
  if (response.status === 401 || response.status === 402 || response.status === 403) return HARD_REST_MS;
  if (response.status === 400) {
    const text = await response.clone().text().catch(() => '');
    if (/credit balance|billing|spend limit|usage limit/i.test(text)) return HARD_REST_MS;
  }
  return 0;
}

/**
 * Whether a refusal says the key's credit for its cycle is used up (RT-0701): 402, or a 429 / 400 whose answer names
 * the usage limit ("You have reached your specified API usage limits"). A plain 429 rate limit is not one.
 */
export async function isUsageLimit(response: Response): Promise<boolean> {
  if (response.status === 402) return true;
  if (response.status !== 429 && response.status !== 400) return false;
  const text = await response.clone().text().catch(() => '');
  return /usage limit/i.test(text);
}

/** Header carrying the slot that served a call (RT-0701); JSON answers also carry it as usage.rt_key_slot. */
export const KEY_SLOT_HEADER = 'x-rt-key-slot';
/**
 * Why the call was not served by the key it preferred (RT-1182): gateway_<status>, gateway_unreadable, gateway_resting,
 * structured_direct, usage_limit, overload_<status>; since RT-1512 also gateway_unreachable / key_unreachable (the call
 * threw: proxy down, connection reset) and gateway_media_cap (too many picture bytes for the proxy).
 */
export const FALLBACK_REASON_HEADER = 'x-rt-fallback-reason';

/** Optional hooks of failoverFetch (RT-0701); without them it behaves as before RT-0701. */
export interface FailoverHooks {
  /** Slots whose cycle credit is spent, each with its reset instant (epoch ms): they rest until then. */
  exhausted?: () => Promise<Map<number, number>>;
  /** Epoch ms of a slot's next cycle reset: a usage-limit refusal rests the key until then. */
  resetAt?: (slot: number, now: number) => number;
  /** Records a call's outcome per slot; 5 failures in a row pause the key for 24 h (keyHealth.ts), read back via `exhausted`. */
  outcome?: (slot: number, failed: boolean) => Promise<void>;
}

/** Reports an outcome to the hooks; a failing write must never fail the call. */
async function noteOutcome(hooks: FailoverHooks, slot: number, failed: boolean): Promise<void> {
  if (!hooks.outcome) return;
  try {
    await hooks.outcome(slot, failed);
  } catch (error) {
    console.error(JSON.stringify({ event: 'ai_key_outcome_failed', slot, error: String(error) }));
  }
}

type ServedListener = (slot: number, lane: KeyLane) => void;
let servedListener: ServedListener | null = null;
/** Per-isolate listener told which slot served each successful call (the golden-set runner prints it). */
export const onKeyServed = (listener: ServedListener | null): void => { servedListener = listener; };

/** The answer marked with the slot that served it, so recordUsage can store it (usageOf reads usage.rt_key_slot). */
async function tagServed(response: Response, slot: number, lane: KeyLane, reason = ''): Promise<Response> {
  servedListener?.(slot, lane);
  const headers = new Headers(response.headers);
  headers.set(KEY_SLOT_HEADER, String(slot));
  if (reason) headers.set(FALLBACK_REASON_HEADER, reason);
  const init = { status: response.status, statusText: response.statusText, headers };
  if (!response.ok || !/application\/json/i.test(headers.get('content-type') ?? '')) return new Response(response.body, init);
  const text = await response.text();
  headers.delete('content-length');
  return new Response(withSlot(text, slot, reason), init);
}

/** The JSON text with usage.rt_key_slot set; any other text (not an object with usage) comes back unchanged. */
function withSlot(text: string, slot: number, reason = ''): string {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return text; // not JSON after all: the SDK reports it as it would have without the tag
  }
  if (!json || typeof json !== 'object' || !('usage' in json) || !json.usage || typeof json.usage !== 'object') return text;
  (json.usage as Record<string, unknown>).rt_key_slot = slot;
  if (reason) (json.usage as Record<string, unknown>).rt_fallback_reason = reason;
  return JSON.stringify(json);
}

/** Rests the slots whose cycle is spent until their reset; a failing budget read leaves the order as it was. */
async function restExhausted(keys: ApiKey[], lane: KeyLane, hooks: FailoverHooks): Promise<void> {
  if (!hooks.exhausted) return;
  let spent: Map<number, number>;
  try {
    spent = await hooks.exhausted();
  } catch (error) {
    console.error(JSON.stringify({ event: 'ai_key_budget_read_failed', lane, error: String(error) }));
    return;
  }
  const now = Date.now();
  keys.forEach((k, index) => {
    const until = spent.get(k.slot);
    if (!until || until <= now || (resting.get(index) ?? 0) >= until) return;
    resting.set(index, until);
    console.warn(JSON.stringify({ event: 'ai_key_failover', lane, from: k.slot, reason: 'cycle_spent', rest_ms: until - now }));
  });
}

/**
 * The Kiro proxy runs on a small machine (RT-1512): kirocc was OOM-killed on an acceptance check carrying a dozen
 * screenshots (2026-11-28). A call whose inline pictures/documents (base64 data) exceed GATEWAY_MAX_MEDIA_BYTES, or
 * whose body exceeds GATEWAY_MAX_BODY_BYTES, skips the gateway and goes to the direct keys; a gateway-only hub still
 * sends it. A key whose call throws rests UNREACHABLE_REST_MS when it is the gateway, so a dead proxy is not retried
 * on every call.
 */
export const GATEWAY_MAX_MEDIA_BYTES = 2_000_000;
const GATEWAY_MAX_BODY_BYTES = 6_000_000;
const UNREACHABLE_REST_MS = 5 * 60_000;

/** Characters of base64 data in the request's image/document sources (0 for a body that is not JSON). */
export function inlineMediaBytes(body: string): number {
  if (!body.includes('"base64"')) return 0;
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return 0; // not JSON: the API refuses it on its own, nothing to weigh
  }
  let total = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record.type === 'base64' && typeof record.data === 'string') total += record.data.length;
    Object.values(record).forEach(walk);
  };
  walk(json);
  return total;
}

/** Whether the body is too heavy for the gateway key (see GATEWAY_MAX_MEDIA_BYTES). */
const tooHeavyForGateway = (body: string | null): boolean =>
  body !== null && (body.length > GATEWAY_MAX_BODY_BYTES || inlineMediaBytes(body) > GATEWAY_MAX_MEDIA_BYTES);

/** The call's URL moved onto a gateway base URL (path and query kept); unchanged without one. */
function routeTo(input: RequestInfo | URL, baseUrl?: string): RequestInfo | URL {
  if (!baseUrl) return input;
  const url = new URL(input instanceof Request ? input.url : String(input));
  return `${baseUrl}${url.pathname}${url.search}`;
}

/** Random source for the direct-key shuffle; tests replace it. */
let randomSource: () => number = Math.random;
export const setKeyRandom = (fn: (() => number) | null): void => { randomSource = fn ?? Math.random; };
function shuffleInPlace(list: number[]): void {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(randomSource() * (i + 1));
    [list[i], list[j]] = [list[j]!, list[i]!];
  }
}

/** A fetch that sends each call with the lane's key and moves on to the next key when one is refused. */
export function failoverFetch(keys: ApiKey[], lane: KeyLane, base: typeof fetch = fetch, hooks: FailoverHooks = {}, preferGateway = false): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    await restExhausted(keys, lane, hooks);
    let order = keyOrder(keys.length, lane, Date.now());
    // The gateway key (key 3, Kiro, prepaid credit) ignores `output_config`. A client with `preferGateway` (accept check,
    // health check: their golden-set scores hold on it, 2026-11-23) sends it first, and a json_schema call reaches it as a
    // forced tool call (gatewayStructured.ts); a spent or refusing gateway rests and the direct keys carry the call.
    // Every other client keeps structured calls (and any call with own tools or streaming) on the direct keys, unless the
    // gateway is the hub's only key; its plain calls follow the lane order. The lane split stays among the direct keys.
    const body = typeof init?.body === 'string' ? init.body : null;
    const structured = body !== null && body.includes('"output_config"');
    const heavy = keys.some((k) => k.baseUrl) && tooHeavyForGateway(body);
    const forced = preferGateway && structured && !heavy ? toForcedTool(body) : null;
    const now0 = Date.now();
    const awakeNow = (i: number): boolean => (resting.get(i) ?? 0) <= now0;
    const directs = keys.map((k, i) => (k.baseUrl ? -1 : i)).filter((i) => i >= 0);
    // Kiro first, Claude keys shuffled (2026-11-28): each call draws a random order among the direct keys, so the
    // paid Claude keys share the calls that Kiro does not take; `lane` only labels logs now.
    shuffleInPlace(directs);
    const gateways = keys.map((k, i) => (k.baseUrl ? i : -1)).filter((i) => i >= 0);
    if (((structured && !forced) || heavy) && directs.length > 0) order = [...directs.filter(awakeNow), ...directs.filter((i) => !awakeNow(i))];
    else if (gateways.length > 0 && directs.length > 0) {
      const ranked = [...gateways.filter(awakeNow), ...directs.filter(awakeNow)];
      order = [...ranked, ...[...gateways, ...directs].filter((i) => !ranked.includes(i))];
    }
    else if (gateways.length === 0 && directs.length > 1) order = [...directs.filter(awakeNow), ...directs.filter((i) => !awakeNow(i))];
    let last: Response | null = null;
    let reason = '';
    if (heavy && gateways.length > 0 && directs.length > 0) {
      reason = 'gateway_media_cap';
      console.warn(JSON.stringify({ event: 'ai_gateway_media_cap', lane, body_bytes: body!.length }));
    } else if (preferGateway && gateways.length > 0 && !keys[order[0]!]!.baseUrl) reason = structured && !forced ? 'structured_direct' : 'gateway_resting';
    for (const [n, index] of order.entries()) {
      const { key, baseUrl, via } = keys[index]!;
      const headers = new Headers(init?.headers);
      headers.set('x-api-key', key);
      if (baseUrl) {
        headers.set('authorization', `Bearer ${key}`);
        // kirocc (the Kiro proxy) refuses a call without a Claude Code session id; one fresh id per call is enough.
        if (!headers.has('x-claude-code-session-id')) headers.set('x-claude-code-session-id', crypto.randomUUID());
      } else headers.delete('authorization');
      const send: typeof fetch = via ? ((u, i) => via.fetch(u as string, i)) as typeof fetch : base;
      const useForced = Boolean(baseUrl && forced);
      const gatewayBody = baseUrl ? (useForced ? forced! : body !== null ? body : null) : null;
      const more = n < order.length - 1;
      let response: Response;
      let raw = '';
      try {
        response = await send(routeTo(input, baseUrl), { ...init, headers, ...(gatewayBody !== null ? { body: upgradeModel(gatewayBody) } : {}) });
        if (useForced && response.ok) raw = await response.clone().text();
      } catch (error) {
        // A call that throws (the Kiro proxy OOM-killed, a reset connection: APIConnectionError, RT-1512) goes on to the
        // next key; the gateway rests so the next calls skip it. A caller's abort (timeout) or the last key rethrows.
        if (init?.signal?.aborted) throw error;
        await noteOutcome(hooks, keys[index]!.slot, true);
        if (!more) throw error;
        const slot = keys[index]!.slot;
        if (baseUrl) resting.set(index, Date.now() + UNREACHABLE_REST_MS);
        reason = baseUrl ? 'gateway_unreachable' : 'key_unreachable';
        console.warn(JSON.stringify({ event: 'ai_key_failover', lane, from: slot, to: keys[order[n + 1]!]!.slot, reason, rest_ms: baseUrl ? UNREACHABLE_REST_MS : 0, error: String(error).slice(0, 300) }));
        continue;
      }
      if (useForced && response.ok) {
        const converted = fromForcedTool(raw);
        if (converted === null) {
          // No complete tool call (cut off or prose): the next key answers; as the last key the raw answer goes back.
          console.warn(JSON.stringify({ event: 'ai_gateway_structured_unreadable', lane, slot: keys[index]!.slot, more, head: raw.slice(0, 200) }));
          if (more) { reason = 'gateway_unreadable'; last = response; continue; }
        } else {
          const h = new Headers(response.headers);
          h.delete('content-length');
          response = new Response(converted, { status: response.status, statusText: response.statusText, headers: h });
        }
      }
      const slot = keys[index]!.slot;
      if (response.ok || isKeyFailure(response.status)) await noteOutcome(hooks, slot, !response.ok);
      // A usage-limit refusal rests the key until its cycle resets (RT-0701), even the last key tried.
      const spent = !response.ok && hooks.resetAt && await isUsageLimit(response);
      const rest = spent ? Math.max(0, hooks.resetAt!(slot, Date.now()) - Date.now()) : more ? await restFor(response) : 0;
      if (rest > 0 && !more) {
        resting.set(index, Date.now() + rest);
        console.warn(JSON.stringify({ event: 'ai_key_failover', lane, from: slot, to: null, status: response.status, rest_ms: rest, reason: 'usage_limit' }));
        return response;
      }
      // A gateway key (key 3 behind the Kiro proxy) may lack a model or fail its own way: any refusal other than an
      // overload passes the call to the next key without resting the gateway, so a direct key still answers it.
      if (rest === 0 && more && baseUrl && !response.ok && response.status !== 529) {
        console.warn(JSON.stringify({ event: 'ai_key_failover', lane, from: keys[index]!.slot, to: keys[order[n + 1]!]!.slot, status: response.status, rest_ms: 0 }));
        reason = `gateway_${response.status}`;
        last = response;
        continue;
      }
      if (rest === 0) return response.ok ? tagServed(response, slot, lane, reason) : response;
      resting.set(index, Date.now() + rest);
      reason = spent ? 'usage_limit' : `overload_${response.status}`;
      console.warn(JSON.stringify({ event: 'ai_key_failover', lane, from: slot, to: keys[order[n + 1]!]!.slot, status: response.status, rest_ms: rest, ...(spent ? { reason: 'usage_limit' } : {}) }));
      last = response;
    }
    return last!;
  }) as typeof fetch;
}

/** The hub's Anthropic client for a lane; null without any API key (the AI features are then off). */
export function anthropicClient(env: Env, options: ClientOptions): Anthropic | null {
  const keys = apiKeys(env).filter((k) => !options.slots || options.slots.includes(k.slot));
  if (keys.length === 0) return null;
  const lane = options.lane ?? 'main';
  return new Anthropic({
    apiKey: keys[0]!.key,
    maxRetries: options.maxRetries,
    timeout: options.timeoutMs,
    // Always through failoverFetch (RT-0701): it marks the slot that served the call and rests spent keys.
    fetch: failoverFetch(keys, lane, ((u, i) => fetch(u, i)) as typeof fetch, budgetHooks(env, keys), options.gateway === true),
  });
}

/** The per-key budget hooks of the hub's clients; without a database (scripts) only the reset dates apply. */
function budgetHooks(env: Env, keys: ApiKey[]): FailoverHooks {
  const resetAt = (slot: number, now: number): number => nextReset(now, keyResetDay(env, slot));
  if (!env.DB) return { resetAt };
  return {
    resetAt,
    exhausted: async () => {
      const now = Date.now();
      const [spent, paused] = await Promise.all([exhaustedSlots(env, keys.map((k) => k.slot), now), pausedSlots(env, now)]);
      for (const [slot, until] of paused) spent.set(slot, Math.max(until, spent.get(slot) ?? 0));
      return spent;
    },
    outcome: (slot, failed) => recordKeyOutcome(env, slot, failed, Date.now()),
  };
}
