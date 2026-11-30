import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { createRequest, getRequest } from '../src/services/requests';
import { act, addComment, setWaiting } from '../src/services/workflow';
import { HUB_OWNER_ACTOR_NAMES, SWEEP_EVENT, runNeedsInfoSweep } from '../src/services/needsInfoSweep';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const REVIEWER = { kind: 'owner', id: 'ai:triage', name: 'Trợ lý AI (sơ duyệt)', source: 'web' } as const;

/** What RT-0527 looked like in production before the fix: the owner's "request info" parked owner-direct work. */
async function parkedLikeRt0527(env: Env): Promise<number> {
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, FEATURE, { ownerDirect: true });
  await act(agent, made.id, 'start');
  await setWaiting(agent, made.id, { waiting_on: 'partner', note: 'Phần cũ để HUB tự xử lý hay chờ bên gửi?', options: ['HUB tự xử lý', 'Chờ bên gửi'] });
  const at = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE requests SET status = 'needs_info', resume_status = 'in_progress', waiting_on = '', waiting_note = '', waiting_options = '', updated_at = ?
        WHERE id = ?`,
    ).bind(at, made.id),
    env.DB.prepare(
      `INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
       VALUES (?, 'Chủ dự án', 'owner', 'HUB và agent mới tự xử lý phần cũ luôn', 0, 'web', 'question', ?)`,
    ).bind(made.id, at),
    env.DB.prepare(
      `INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at)
       VALUES (?, 'Chủ dự án', 'owner', 'action:request_info', 'Đang xử lý → Cần bổ sung thông tin', ?)`,
    ).bind(made.id, at),
  ]);
  return made.id;
}

describe('needs_info sweep (RT-0553)', () => {
  it('resumes stuck or answered requests, leaves unanswered ones, and is idempotent', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER); const partner = ctxOf(env, PARTNER); const agent = ctxOf(env, AGENT);

    const stuck = await parkedLikeRt0527(env);

    // A partner request the owner asked about, answered with a plain comment instead of "resubmit".
    const replied = await createRequest(partner, FEATURE);
    await act(owner, replied.id, 'approve');
    await act(agent, replied.id, 'start');
    await act(owner, replied.id, 'request_info', { note: 'Phiếu bếp in ở máy nào?' });
    await addComment(partner, replied.id, { body: 'Máy in bếp nóng ở chi nhánh 1.' });

    // Asked, no reply yet: stays with its requester.
    const silent = await createRequest(partner, FEATURE);
    await act(owner, silent.id, 'request_info', { note: 'Cần ảnh mẫu phiếu.' });

    // Pre-review intake question on owner-direct work with no reply: left alone.
    const intake = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(ctxOf(env, REVIEWER), intake.id, 'request_info', { note: 'Cần nêu chi nhánh cụ thể.' });

    // An agent's note after the question is not an answer.
    const agentNote = await createRequest(partner, FEATURE);
    await act(owner, agentNote.id, 'approve');
    await act(agent, agentNote.id, 'start');
    await act(agent, agentNote.id, 'request_info', { note: 'Cần tài khoản thử nghiệm.' });
    await addComment(agent, agentNote.id, { body: 'Nhắc lại: cần tài khoản thử nghiệm.' });

    // On a partner's request an owner's nudge is not the partner's answer.
    const nudged = await createRequest(partner, FEATURE);
    await act(owner, nudged.id, 'request_info', { note: 'Cần ảnh chụp màn hình lỗi.' });
    await addComment(owner, nudged.id, { body: 'Nhắc bên gửi bổ sung ảnh giúp.' });

    const first = await runNeedsInfoSweep(env);
    expect(first).toEqual({ checked: 6, resumed: 2, failed: 0 });

    const fixed = await getRequest(owner, stuck);
    expect(fixed).toMatchObject({ status: 'in_progress', resume_status: null, waiting_on: '' });
    expect(fixed.events.some((event) => event.kind === SWEEP_EVENT && event.detail.includes('chủ dự án hỏi'))).toBe(true);

    const resumed = await getRequest(owner, replied.id);
    expect(resumed.status).toBe('in_progress');
    expect(resumed.events.find((event) => event.kind === SWEEP_EVENT)?.detail).toContain('Máy in bếp nóng ở chi nhánh 1.');

    expect((await getRequest(owner, silent.id)).status).toBe('needs_info');
    expect((await getRequest(owner, intake.id)).status).toBe('needs_info');
    expect((await getRequest(owner, agentNote.id)).status).toBe('needs_info');

    expect((await getRequest(owner, nudged.id)).status).toBe('needs_info');

    expect(await runNeedsInfoSweep(env)).toEqual({ checked: 4, resumed: 0, failed: 0 });
    const events = (await getRequest(owner, stuck)).events.filter((event) => event.kind === SWEEP_EVENT);
    expect(events).toHaveLength(1);
  });

  it('sends an intake question answered by a comment back to the owner queue', async () => {
    const env = testEnv(); const partner = ctxOf(env, PARTNER);
    const made = await createRequest(partner, FEATURE);
    await act(ctxOf(env, REVIEWER), made.id, 'request_info', { note: 'Chi nhánh nào bị ảnh hưởng?' });
    await addComment(partner, made.id, { body: 'Chỉ chi nhánh 2.' });
    expect((await runNeedsInfoSweep(env)).resumed).toBe(1);
    expect((await getRequest(ctxOf(env, OWNER), made.id)).status).toBe('submitted');
  });
});

describe('hub owner-kind actors', () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []));

  it('lists every owner-kind hub actor defined in src/ by name', () => {
    const defined = files(join(__dirname, '..', 'src')).flatMap((file) => [...readFileSync(file, 'utf8')
      .matchAll(/kind: 'owner', id: '(?:ai:[^']*|system:[^']*|inspect)', name: '([^']+)'/g)].map((match) => match[1]!));
    expect(defined.length).toBeGreaterThanOrEqual(9);
    expect(defined.filter((name) => !HUB_OWNER_ACTOR_NAMES.includes(name))).toEqual([]);
  });
});
