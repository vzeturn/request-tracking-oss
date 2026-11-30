import Anthropic from '@anthropic-ai/sdk';
import type { MessageCreateParamsNonStreaming as BetaMessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/messages/messages';
import type { Env } from '../env';
import { apiKeys, type ApiKey } from './client';
import type { OpsResponse } from './opsAgent';

/**
 * Anthropic Message Batches (RT-1689, ADR 0177): non-urgent background calls are sent as one batch, billed at half
 * the token price and answered within 24 hours (usually minutes). The port below is what the hub's services use; tests
 * hand in a fake. A batch can only be read with the key (workspace) that created it, so the client is pinned to one
 * direct key slot and never fails over; the gateway key (slot 3, Kiro) has no batch endpoint and is never used.
 */

export type BatchState = 'in_progress' | 'canceling' | 'ended';

export interface BatchItem {
  /** Unique within the batch: 1-64 characters of [A-Za-z0-9_-]. */
  customId: string;
  params: BetaMessageCreateParamsNonStreaming;
}

export interface BatchRef { id: string; state: BatchState }

/** One result line: the answer when it succeeded, the reason otherwise ('errored', 'canceled', 'expired'). */
export interface BatchOutcome {
  customId: string;
  type: 'succeeded' | 'errored' | 'canceled' | 'expired';
  response?: OpsResponse & { model: string };
  error?: string;
}

export interface BatchClient {
  /** The key slot every call of this client goes through (stored with the batch). */
  slot: number;
  create(items: BatchItem[]): Promise<BatchRef>;
  retrieve(id: string): Promise<BatchRef>;
  /** Every result line of an ended batch. */
  results(id: string): Promise<BatchOutcome[]>;
}

/** Background lane first (key 2), then key 1; keys behind a gateway are skipped. */
const PREFERRED_SLOTS = [2, 1];
const direct = (k: ApiKey): boolean => !k.baseUrl && !k.via;

/** The real client on `slot` (or the preferred direct key); null when no such key is set. */
export function anthropicBatchClient(env: Env, slot?: number): BatchClient | null {
  const keys = apiKeys(env).filter(direct);
  const key = slot !== undefined
    ? keys.find((k) => k.slot === slot)
    : PREFERRED_SLOTS.map((s) => keys.find((k) => k.slot === s)).find(Boolean);
  if (!key) return null;
  const sdk = new Anthropic({ apiKey: key.key, maxRetries: 1, timeout: 60_000 });
  const ref = (b: { id: string; processing_status: BatchState }): BatchRef => ({ id: b.id, state: b.processing_status });
  return {
    slot: key.slot,
    create: async (items) => ref(await sdk.messages.batches.create({
      // The beta and GA request bodies are the same JSON; the hub builds its params with the beta types.
      requests: items.map((i) => ({ custom_id: i.customId, params: i.params as unknown as MessageCreateParamsNonStreaming })),
    })),
    retrieve: async (id) => ref(await sdk.messages.batches.retrieve(id)),
    results: async (id) => {
      const out: BatchOutcome[] = [];
      for await (const line of await sdk.messages.batches.results(id)) {
        const r = line.result;
        if (r.type === 'succeeded') out.push({ customId: line.custom_id, type: 'succeeded', response: r.message as unknown as OpsResponse & { model: string } });
        else if (r.type === 'errored') out.push({ customId: line.custom_id, type: 'errored', error: r.error.error.message.slice(0, 300) });
        else out.push({ customId: line.custom_id, type: r.type });
      }
      return out;
    },
  };
}
