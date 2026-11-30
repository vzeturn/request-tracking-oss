import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import { IMPROVE_MAX_TOKENS, runImproveModel } from '../src/ai/selfImprove';

const clientOf = (reply: OpsResponse, seen: Array<Record<string, unknown>>): OpsClient => ({ beta: { messages: { create: async (p) => {
  seen.push(p as unknown as Record<string, unknown>);
  return reply;
} } } });

describe('runImproveModel', () => {
  afterEach(() => vi.restoreAllMocks());

  it('leaves room for adaptive thinking plus the JSON answer', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const answer = { assessment: [{ dimension: 'D1', score: 3, evidence: 'e', gap: 'g' }], lessons: [], proposals: [] };
    const run = await runImproveModel(clientOf({ stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: JSON.stringify(answer) }] }, seen), 'm', 's', 'p');
    expect(seen[0]!.max_tokens).toBe(IMPROVE_MAX_TOKENS);
    expect(run.assessment).toHaveLength(1);
  });

  it('reports a cut answer instead of saving nothing silently', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const run = await runImproveModel(clientOf({ stop_reason: 'max_tokens', usage: { input_tokens: 1, output_tokens: IMPROVE_MAX_TOKENS }, content: [{ type: 'text', text: '{"assessment":[' }] }, []), 'm', 's', 'p');
    expect(run.stop).toBe('max_tokens');
    expect(run.assessment).toEqual([]);
    expect(warn.mock.calls.some(([line]) => String(line).includes('improve_output_cut'))).toBe(true);
  });
});
