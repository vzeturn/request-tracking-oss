import { describe, expect, it } from 'vitest';
import { runAcceptCheck } from '../src/services/acceptCheck';
import { runAcceptModel } from '../src/ai/acceptCheck';
import { delivered, fakeClient, loopEnv, raw, reply } from './acceptKit';

const CHEAP = 'claude-haiku-5-5';
const STRONG = 'claude-sonnet-5-5';
type Check = { model: string; first_model: string; escalation: string; cost_usd: number; state: string };
const check = (env: ReturnType<typeof loopEnv>, id: number): Check =>
  raw(env).prepare('SELECT * FROM accept_checks WHERE request_id = ?').get(id) as Check;

describe('acceptance check: cheap model first, strong model when ambiguous (ADR 0068)', () => {
  it('runs one call on the cheap model when every criterion is clear', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const { client, calls } = fakeClient([reply([{ status: 'met', clear: true }])]);
    await runAcceptCheck(env, Date.now(), client);
    expect(calls.map((c) => c.model)).toEqual([CHEAP]);
    expect(check(env, id)).toMatchObject({ model: CHEAP, first_model: CHEAP, escalation: '', state: 'pass' });
  });

  it('escalates to the strong model for a criterion that is not clear and keeps round 2 verdict', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const { client, calls } = fakeClient([
      reply([{ status: 'met', clear: false, name: 'Phiếu in đúng khổ' }]),
      reply([{ status: 'not_met', clear: true, name: 'Phiếu in đúng khổ' }]),
    ]);
    const result = await runAcceptCheck(env, Date.now(), client);
    expect(calls.map((c) => c.model)).toEqual([CHEAP, STRONG]);
    expect(result.state).toBe('fail');
    const row = check(env, id);
    expect(row).toMatchObject({ model: STRONG, first_model: CHEAP, state: 'fail' });
    expect(row.escalation).toContain('ambiguous');
    expect(row.escalation).toContain('Phiếu in đúng khổ');
    expect(row.cost_usd).toBeGreaterThan(0);
    // Both rounds are recorded as usage.
    expect(raw(env).prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'accept'").get()).toEqual({ n: 2 });
    const evidence = [...(env.FILES as unknown as { store: Map<string, { bytes: ArrayBuffer }> }).store.values()]
      .map((f) => new TextDecoder().decode(f.bytes)).find((t) => t.includes('Mô hình:'));
    expect(evidence).toContain(`Mô hình: ${CHEAP} → ${STRONG} (lên mô hình mạnh vì: ambiguous`);
  });

  it('escalates when round 1 gives no verdict', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const broken = { stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text' as const, text: 'không phải JSON' }] };
    const { client, calls } = fakeClient([broken, reply([{ status: 'met', clear: true }])]);
    await runAcceptCheck(env, Date.now(), client);
    expect(calls).toHaveLength(2);
    expect(check(env, id)).toMatchObject({ escalation: 'unreadable', model: STRONG, state: 'pass' });
  });

  it('confirms a hard request pass on the strong model, but not an easy one', async () => {
    const env = loopEnv();
    const id = await delivered(env, 'urgent');
    const { client, calls } = fakeClient([reply([{ status: 'met', clear: true }])]);
    await runAcceptCheck(env, Date.now(), client);
    expect(calls.map((c) => c.model)).toEqual([CHEAP, STRONG]);
    expect(check(env, id)).toMatchObject({ escalation: 'hard_pass', first_model: CHEAP, model: STRONG });
  });

  it('does not rerun when the budget downgrades the strong tier, and records why', async () => {
    const env = loopEnv({ AI_DAILY_USD: '1' });
    // Just under the optional-work limit of the day (0.75): the first call fits, the second would not.
    raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, list_cost_usd, created_at) VALUES ('ops', 'm', 0.7498, 0.7498, '${new Date().toISOString()}')`);
    const id = await delivered(env);
    const { client, calls } = fakeClient([reply([{ status: 'met', clear: false }])]);
    await runAcceptCheck(env, Date.now(), client);
    expect(calls).toHaveLength(1);
    expect(check(env, id).escalation).toBe('ambiguous: Tiêu chí 1 (bỏ qua: hết ngân sách)');
  });
});

describe('acceptance prompt is cacheable', () => {
  it('sends system as a cached block and the request prefix as a cached first user block', async () => {
    const env = loopEnv();
    await delivered(env);
    const { client, calls } = fakeClient([reply([{ status: 'met', clear: true }])]);
    await runAcceptCheck(env, Date.now(), client);
    const call = calls[0] as { system: Array<{ text: string; cache_control?: unknown }>; messages: Array<{ content: Array<{ text: string; cache_control?: unknown }> }> };
    expect(Array.isArray(call.system)).toBe(true);
    expect(call.system[0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    const blocks = call.messages[0]!.content;
    expect(blocks[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(blocks[0]!.text).toContain('# Yêu cầu');
    expect(blocks[1]!.cache_control).toBeUndefined();
    expect(blocks[1]!.text).toContain('# Bàn giao');
  });

  it('keeps the plain prompt when there is no prefix', async () => {
    const { client, calls } = fakeClient([reply([{ status: 'met' }])]);
    await runAcceptModel(client, CHEAP, { system: 's', prompt: 'p' });
    expect((calls[0] as { messages: Array<{ content: unknown }> }).messages[0]!.content).toBe('p');
  });
});
