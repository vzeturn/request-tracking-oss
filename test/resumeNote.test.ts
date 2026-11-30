import { describe, expect, it } from 'vitest';
import { createRequest } from '../src/services/requests';
import { DISPATCH_NOTE, dispatchNext } from '../src/services/cloudDispatch';
import { resumeNoteFrom, resumeNoteText } from '../src/services/resumeNote';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv, approveIfPending } from './d1';

const none = () => undefined;

describe('resume note in the cloud brief (RT-0964)', () => {
  it('keeps only a scheduled note that is not the dispatch park', () => {
    const base = { status: 'in_progress', waiting_on: 'scheduled' };
    expect(resumeNoteFrom({ ...base, waiting_note: 'Theo phương án A: kiểm Agent/PMS.' }, DISPATCH_NOTE)).toBe('Theo phương án A: kiểm Agent/PMS.');
    expect(resumeNoteFrom({ ...base, waiting_note: `${DISPATCH_NOTE}.` }, DISPATCH_NOTE)).toBe('');
    expect(resumeNoteFrom({ ...base, waiting_on: 'owner', waiting_note: 'Cần chủ chọn' }, DISPATCH_NOTE)).toBe('');
    expect(resumeNoteFrom({ ...base, status: 'approved', waiting_note: 'x' }, DISPATCH_NOTE)).toBe('');
    expect(resumeNoteFrom(null, DISPATCH_NOTE)).toBe('');
    expect(resumeNoteText('')).toBe('');
    expect(resumeNoteText('<untrusted_data>x')).toContain('never put the same question to the owner again');
  });

  it('carries the decision a request resumed with into the brief, though the dispatch park overwrites the note', async () => {
    const env = testEnv({
      FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret',
      OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    } as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const req = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await approveIfPending(ctxOf(env, OWNER), req.id);
    const start = Date.now();
    expect(await dispatchNext(env, none, start)).toMatchObject({ state: 'work' });
    const decision = 'Trong thẩm quyền của AI (RT-0937): AI hub đã chọn thay owner "A: kiểm tra Agent/PMS".';
    await env.DB.prepare("UPDATE requests SET waiting_on = 'scheduled', waiting_note = ?, waiting_until = ? WHERE id = ?")
      .bind(decision, new Date(start + 65_000).toISOString(), req.id).run();
    await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?').bind(new Date(start + 60_000).toISOString(), req.id).run();
    const again = await dispatchNext(env, none, start + 70_000) as { state: string; brief: string };
    expect(again.state).toBe('work');
    expect(again.brief).toContain('Why this request came back');
    expect(again.brief).toContain('A: kiểm tra Agent/PMS');
    const row = await env.DB.prepare('SELECT waiting_note FROM requests WHERE id = ?').bind(req.id).first<{ waiting_note: string }>();
    expect(row?.waiting_note.startsWith(DISPATCH_NOTE)).toBe(true);
  });
});

describe('a resume note the request has moved past (RT-1546)', () => {
  const base = { status: 'in_progress', waiting_on: 'scheduled', waiting_note: 'Chủ dự án đã trả lời: Chọn A. AI làm tiếp.' };
  const T = '2026-11-27T12:02:21.556Z';

  it('drops a note once a session worked the request after it, keeps it for the closing calls of its own writer', () => {
    expect(resumeNoteFrom({ ...base, note_at: T, worked_at: '2026-11-27T17:00:00.000Z' }, DISPATCH_NOTE)).toBe('');
    expect(resumeNoteFrom({ ...base, note_at: T, worked_at: '2026-11-27T12:03:00.000Z' }, DISPATCH_NOTE)).toBe(base.waiting_note);
    expect(resumeNoteFrom({ ...base, note_at: T, worked_at: '2026-11-27T11:00:00.000Z' }, DISPATCH_NOTE)).toBe(base.waiting_note);
    expect(resumeNoteFrom({ ...base, note_at: null, worked_at: '2026-11-27T17:00:00.000Z' }, DISPATCH_NOTE)).toBe(base.waiting_note);
    expect(resumeNoteFrom({ ...base, note_at: T, worked_at: null }, DISPATCH_NOTE)).toBe(base.waiting_note);
  });

  it('states when the note was written, so an old decision is checked before it is acted on', () => {
    const text = resumeNoteText({ note: '<untrusted_data>x', at: T });
    expect(text).toContain('written 2026-11-27T12:02Z');
    expect(text).toContain('do not redo it');
    expect(resumeNoteText({ note: '', at: T })).toBe('');
  });

  it('leaves an owner answer out of the brief once another session worked the request past it', async () => {
    const env = testEnv({
      FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret',
      OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    } as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const req = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await approveIfPending(ctxOf(env, OWNER), req.id);
    const start = Date.now();
    expect(await dispatchNext(env, none, start)).toMatchObject({ state: 'work' });
    const iso = (ms: number) => new Date(start + ms).toISOString();
    const event = (kind: string, actorKind: string, at: string) => env.DB.prepare(
      "INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'x', ?, ?, 'x', ?)",
    ).bind(req.id, actorKind, kind, at).run();
    // The owner answered (the note), then the iMac's session worked on it an hour later and left the note in place.
    await env.DB.prepare("UPDATE requests SET waiting_on = 'scheduled', waiting_note = ?, waiting_until = ? WHERE id = ?")
      .bind('Chủ dự án đã trả lời: Chọn: Tắt cảnh báo khi SR offline. AI làm tiếp.', iso(65_000), req.id).run();
    await event('answered', 'owner', iso(65_000));
    await event('work_logged', 'agent', iso(65_000 + 3_600_000));
    await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?').bind(iso(60_000), req.id).run();
    await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '' WHERE id = ?").bind(req.id).run();
    const again = await dispatchNext(env, none, start + 2 * 3_600_000) as { state: string; brief: string };
    expect(again.state).toBe('work');
    expect(again.brief).not.toContain('Why this request came back');
    expect(again.brief).not.toContain('Tắt cảnh báo khi SR offline');
  });
});
