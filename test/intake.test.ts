import { describe, expect, it } from 'vitest';
import type { IntakeAssistant, IntakeTurn } from '../src/ai/intake';
import { intakeTurn } from '../src/services/intake';
import { OWNER, PARTNER, ctxOf, testEnv } from './d1';

const EMPTY_DRAFT: IntakeTurn['draft'] = {
  project_id: '', type: null, title: '', priority: 'normal', severity: null, desired_date: '', description: '',
  business_reason: '', current_behavior: '', expected_behavior: '', steps_to_reproduce: '', acceptance_criteria: '',
  location: '', environment: '', affected_scope: '',
};

function fake(turn: Partial<IntakeTurn> & { draft?: Partial<IntakeTurn['draft']> }) {
  const seen: Array<{ projects: string[]; messages: number }> = [];
  const assistant: IntakeAssistant = async (projects, messages) => {
    seen.push({ projects: projects.map((p) => p.id), messages: messages.length });
    return {
      turn: { reply: 'Bạn muốn sửa ở màn hình nào?', ready: false, ...turn, draft: { ...EMPTY_DRAFT, ...turn.draft } },
      model: 'fake', inputTokens: 900, outputTokens: 200, costUsd: 0.004,
    };
  };
  return { assistant, seen };
}

const say = (...texts: string[]) => ({ messages: texts.map((text) => ({ role: 'user', text })) });

describe('AI intake', () => {
  it('answers with a question and a partial draft that is not ready', async () => {
    const env = testEnv();
    const { assistant, seen } = fake({ draft: { type: 'bug', title: 'Phiếu bếp in thiếu món' } });
    const out = await intakeTurn(ctxOf(env, PARTNER), { messages: [{ role: 'user', text: 'bếp in thiếu món' }] }, assistant);
    expect(out.ready).toBe(false);
    expect(out.draft.title).toBe('Phiếu bếp in thiếu món');
    expect(out.gaps.project_id).toBeTruthy();
    expect(seen[0]!.projects.length).toBeGreaterThan(0);
  });

  it('is ready only when the draft would pass the form validation', async () => {
    const env = testEnv();
    const probe = await intakeTurn(ctxOf(env, PARTNER), say('x'), fake({}).assistant);
    expect(probe.ready).toBe(false);
    const projects = await env.DB.prepare('SELECT id FROM projects WHERE active = 1 LIMIT 1').first<{ id: string }>();
    const full = { project_id: projects!.id, type: 'feature' as const, title: 'In phiếu riêng cho từng món', description: 'Bếp cần phiếu riêng cho từng món sau phiếu tổng để xào nấu đúng thứ tự.' };
    const ok = await intakeTurn(ctxOf(env, PARTNER), say('đủ rồi'), fake({ ready: true, draft: full }).assistant);
    expect(ok.ready).toBe(true);
    expect(ok.gaps).toEqual({});
    const lying = await intakeTurn(ctxOf(env, PARTNER), say('đủ rồi'), fake({ ready: true, draft: { ...full, title: 'ab' } }).assistant);
    expect(lying.ready).toBe(false);
  });

  it('drops a project id the model invented', async () => {
    const env = testEnv();
    const out = await intakeTurn(ctxOf(env, PARTNER), say('x'), fake({ draft: { project_id: 'khong-co' } }).assistant);
    expect(out.draft.project_id).toBe('');
  });

  it('rejects malformed conversations, viewers and a disabled assistant', async () => {
    const env = testEnv();
    const { assistant } = fake({});
    await expect(intakeTurn(ctxOf(env, PARTNER), { messages: [] }, assistant)).rejects.toMatchObject({ status: 400 });
    await expect(intakeTurn(ctxOf(env, PARTNER), { messages: [{ role: 'assistant', text: 'hi' }] }, assistant)).rejects.toMatchObject({ status: 400 });
    await expect(intakeTurn(ctxOf(env, PARTNER), say('x'), null)).rejects.toMatchObject({ status: 503 });
    await expect(intakeTurn(ctxOf(env, { ...PARTNER, kind: 'viewer' }), say('x'), assistant)).rejects.toMatchObject({ status: 403 });
  });

  it('stops a person at the daily limit but not someone else', async () => {
    const env = testEnv();
    env.INTAKE_DAILY_TURNS = '2';
    const { assistant } = fake({});
    await intakeTurn(ctxOf(env, PARTNER), say('a'), assistant);
    await intakeTurn(ctxOf(env, PARTNER), say('b'), assistant);
    await expect(intakeTurn(ctxOf(env, PARTNER), say('c'), assistant)).rejects.toMatchObject({ status: 429 });
    await expect(intakeTurn(ctxOf(env, OWNER), say('c'), assistant)).resolves.toBeTruthy();
  });
});
