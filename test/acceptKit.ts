// Shared helpers for the acceptance-check reuse and escalation tests (ADR 0068).
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, PARTNER, OWNER, ctxOf, testEnv } from './d1';

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));

export const loopEnv = (overrides: Partial<Env> = {}): Env => testEnv({ OPS_VAULT_KEY: VAULT_KEY, ANTHROPIC_API_KEY: 'sk-test', ...overrides });
type Raw = { exec: (sql: string) => void; prepare: (sql: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } };
export const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;

export function fakeClient(responses: OpsResponse[]) {
  const calls: Array<Record<string, unknown>> = [];
  const client: OpsClient = {
    beta: { messages: { create: async (params) => {
      calls.push(params as unknown as Record<string, unknown>);
      return responses[Math.min(calls.length - 1, responses.length - 1)]!;
    } } },
  };
  return { client, calls };
}

export interface CriterionSpec { status?: string; clear?: boolean; name?: string; provider?: string }

/** A model reply with one row per spec; `clear` is left out when undefined (an old-style answer). */
export function reply(specs: CriterionSpec[]): OpsResponse {
  const criteria = specs.map((s, i) => ({
    criterion: s.name ?? `Tiêu chí ${i + 1}`, status: s.status ?? 'met',
    evidence: s.status === 'met' || !s.status ? 'Kết quả ghi rõ đã in thử.' : '', needed: s.status === 'met' || !s.status ? '' : 'Ảnh phiếu in thử.',
    provider: s.provider ?? 'team', ...(s.clear === undefined ? {} : { clear: s.clear }),
  }));
  return {
    stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 200 },
    content: [{ type: 'text', text: JSON.stringify({ criteria, missing_tools: [], summary: 'Đã đối chiếu.' }) }],
  };
}

export const SOLUTION = 'Thêm phiếu món sau phiếu tổng.';
export const RESULT = 'In ra 1 phiếu tổng và 3 phiếu món.';

/** A partner request approved, started and delivered; returns its id. */
export async function delivered(env: Env, priority?: string): Promise<number> {
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), created.id, 'approve', {});
  await act(ctxOf(env, AGENT), created.id, 'start', {});
  if (priority) raw(env).exec(`UPDATE requests SET priority = '${priority}' WHERE id = ${created.id}`);
  await act(ctxOf(env, AGENT), created.id, 'deliver', { solution: SOLUTION, result: RESULT });
  return created.id;
}

export async function redeliver(env: Env, id: number, solution = SOLUTION): Promise<void> {
  await new Promise((r) => setTimeout(r, 5));
  await act(ctxOf(env, AGENT), id, 'deliver', { solution, result: RESULT });
}
