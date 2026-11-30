/** USD per million tokens (input, output). An unknown model is costed as the dearest so caps err on the safe side. */
export const PRICES: Record<string, [number, number]> = {
  'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5],
};
export const DEAREST: [number, number] = [4, 20];
/** Cache read price as a share of the input price: 0.05× on the 5.5 Opus and Sonnet models, 0.1× elsewhere. */
const READ_RATE: Record<string, number> = { 'claude-opus-5-5': 0.05, 'claude-sonnet-5-5': 0.05 };

/** The fields of an API response's usage block that decide the price. */
export interface RawUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
  /** The hub's API key slot that served the call, added by failoverFetch (RT-0701); absent elsewhere. */
  rt_key_slot?: number;
  /** Why a fallback key served the call (RT-1182), added by failoverFetch; absent when the preferred key answered. */
  rt_fallback_reason?: string;
}

export interface UsageRecord {
  model: string;
  /** Input tokens that were neither read from nor written to the cache. */
  fresh: number;
  cacheRead: number;
  cacheWrite: number;
  outputTokens: number;
  /** What the call cost with the cache. */
  costUsd: number;
  /** What the same call would have cost with no caching at all. */
  listCostUsd: number;
  /** API key slot that served the call (RT-0701); absent = unknown, stored as 0 and counted to key 1. */
  keySlot?: number;
  /** Why the call left its preferred key (RT-1182); absent = it did not. */
  fallbackReason?: string;
}

/**
 * Cache reads cost 0.05–0.1× the input price (READ_RATE), 5-minute writes 1.25× and 1-hour writes 2×; so a prefix
 * pays for itself after the first read within the hour.
 */
export function usageOf(model: string, raw: RawUsage): UsageRecord {
  const [inPrice, outPrice] = PRICES[model] ?? DEAREST;
  const fresh = raw.input_tokens;
  const cacheRead = raw.cache_read_input_tokens ?? 0;
  const cacheWrite = raw.cache_creation_input_tokens ?? 0;
  const write1h = Math.min(cacheWrite, raw.cache_creation?.ephemeral_1h_input_tokens ?? 0);
  const writeUnits = (cacheWrite - write1h) * 1.25 + write1h * 2;
  const out = raw.output_tokens * outPrice;
  return {
    model, fresh, cacheRead, cacheWrite, outputTokens: raw.output_tokens,
    costUsd: ((fresh + writeUnits + cacheRead * (READ_RATE[model] ?? 0.1)) * inPrice + out) / 1_000_000,
    listCostUsd: ((fresh + cacheRead + cacheWrite) * inPrice + out) / 1_000_000,
    ...(typeof raw.rt_key_slot === 'number' ? { keySlot: raw.rt_key_slot } : {}),
    ...(typeof raw.rt_fallback_reason === 'string' ? { fallbackReason: raw.rt_fallback_reason } : {}),
  };
}

/** Message Batches bill every token at half the price; the cache prices apply on top (RT-1689, ADR 0177). */
export const BATCH_RATE = 0.5;

/**
 * A call answered through a Message Batch: the cached price times BATCH_RATE. `listCostUsd` stays the synchronous
 * no-cache price, so the AI usage page's saving shows the batch discount and the cache together.
 */
export function batchUsageOf(model: string, raw: RawUsage, keySlot?: number): UsageRecord {
  const usage = usageOf(model, raw);
  return { ...usage, costUsd: usage.costUsd * BATCH_RATE, ...(keySlot ? { keySlot } : {}) };
}
