import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { createRequest, getRequest } from '../src/services/requests';
import { act, setWaiting } from '../src/services/workflow';
import { MAX_REMINDERS, REMINDER_EVENT, REMIND_AFTER_MS, isReminderDone, reminderText, runWaitReminders } from '../src/services/waitReminder';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const HOUR = 3_600_000;

/** Moves a request's wait (its events and updated_at) back in time, as if it had started `hours` ago. */
async function backdate(env: Env, id: number, hours: number): Promise<void> {
  const at = new Date(Date.now() - hours * HOUR).toISOString();
  await env.DB.batch([
    env.DB.prepare('UPDATE events SET created_at = ? WHERE request_id = ?').bind(at, id),
    env.DB.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').bind(at, id),
  ]);
}

async function reminders(env: Env, id: number): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = ?').bind(id, REMINDER_EVENT).first<{ n: number }>();
  return row?.n ?? 0;
}

async function setup(env: Env) {
  const owner = ctxOf(env, OWNER); const agent = ctxOf(env, AGENT); const partner = ctxOf(env, PARTNER);
  const asked = await createRequest(partner, FEATURE);
  await act(owner, asked.id, 'request_info', { note: 'Cần ảnh mẫu phiếu bếp.' });
  const waiting = await createRequest(partner, FEATURE);
  await act(owner, waiting.id, 'approve');
  await act(agent, waiting.id, 'start');
  await setWaiting(agent, waiting.id, { waiting_on: 'partner', note: 'Chờ bên gửi xác nhận máy in bếp ở chi nhánh nào.' });
  const fresh = await createRequest(partner, FEATURE);
  await act(owner, fresh.id, 'request_info', { note: 'Cần nêu chi nhánh cụ thể.' });
  return { owner, agent, asked: asked.id, waiting: waiting.id, fresh: fresh.id };
}

describe('wait reminders (RT-0862)', () => {
  it('reminds a wait on the requester or partner once after 24 h, never twice in the same episode', async () => {
    const env = testEnv();
    const { owner, asked, waiting, fresh } = await setup(env);
    await backdate(env, asked, 25);
    await backdate(env, waiting, 30);
    await backdate(env, fresh, 23);

    const first = await runWaitReminders(env, Date.now());
    expect(first).toMatchObject({ reminded: 2, failed: 0 });
    expect(await reminders(env, asked)).toBe(1);
    expect(await reminders(env, waiting)).toBe(1);
    expect(await reminders(env, fresh)).toBe(0);
    const detail = await getRequest(owner, waiting);
    const comment = detail.comments.at(-1)!;
    expect(comment).toMatchObject({ internal: false });
    expect(comment.body).toContain('Nhắc phản hồi (tự động theo lịch)');
    expect(comment.body).toContain('Chờ bên gửi xác nhận máy in bếp');
    expect(detail.status).toBe('in_progress');

    const again = await runWaitReminders(env, Date.now() + 3 * REMIND_AFTER_MS);
    expect(again.reminded).toBe(3); // scheduled repeat: the two reminded ones after 24 h, and the fresh one
    expect(await reminders(env, asked)).toBe(2);
    expect(await reminders(env, waiting)).toBe(2);
    expect(await reminders(env, fresh)).toBe(1);
    // the cap: a third reminder, then nothing more in the same episode
    expect((await runWaitReminders(env, Date.now() + 6 * REMIND_AFTER_MS)).reminded).toBe(3);
    expect((await runWaitReminders(env, Date.now() + 9 * REMIND_AFTER_MS)).reminded).toBe(1); // only fresh reaches its third
    expect(await reminders(env, asked)).toBe(MAX_REMINDERS);
  });

  it('reminds again in a new wait episode, and ignores the reminder as an answer', async () => {
    const env = testEnv();
    const { agent, waiting, asked } = await setup(env);
    await backdate(env, waiting, 30);
    await backdate(env, asked, 30);
    expect((await runWaitReminders(env, Date.now())).reminded).toBe(2);
    expect((await getRequest(agent, asked)).status).toBe('needs_info');

    await setWaiting(agent, waiting, { waiting_on: '' });
    await setWaiting(agent, waiting, { waiting_on: 'partner', note: 'Chờ bên gửi gửi ảnh phiếu in thử.' });
    expect((await runWaitReminders(env, Date.now())).reminded).toBe(0);
    expect((await runWaitReminders(env, Date.now() + REMIND_AFTER_MS + HOUR)).reminded).toBe(3); // the new episode, `fresh`, and the repeat on `asked`
    expect(await reminders(env, waiting)).toBe(2);
    expect(await reminders(env, asked)).toBe(2);
  });

  it('leaves waits on the owner or the hub alone', async () => {
    const env = testEnv();
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await setWaiting(agent, made.id, { waiting_on: 'owner', note: 'Chờ chủ dự án chọn máy in mặc định.', options: ['Máy bếp', 'Máy quầy'] });
    await backdate(env, made.id, 48);
    expect(await runWaitReminders(env, Date.now())).toMatchObject({ checked: 0, reminded: 0 });
  });

  it('words the reminder by kind of wait', () => {
    expect(reminderText({ status: 'needs_info', waiting_note: '' }, 26 * HOUR)).toContain('đã 26 giờ');
    expect(reminderText({ status: 'in_progress', waiting_note: 'Chờ ảnh' }, 25 * HOUR)).toContain('Nhóm đang chờ bạn đã 25 giờ: Chờ ảnh');
  });
});

describe('isReminderDone (RT-1048 M4)', () => {
  const now = Date.parse('2026-11-26T00:00:00Z');
  it('waits one interval between reminders and stops at the cap', () => {
    expect(isReminderDone({ reminded: 0, last_reminded: null }, now)).toBe(false);
    expect(isReminderDone({ reminded: 1, last_reminded: new Date(now - HOUR).toISOString() }, now)).toBe(true);
    expect(isReminderDone({ reminded: 1, last_reminded: new Date(now - REMIND_AFTER_MS - HOUR).toISOString() }, now)).toBe(false);
    expect(isReminderDone({ reminded: MAX_REMINDERS, last_reminded: new Date(now - 9 * REMIND_AFTER_MS).toISOString() }, now)).toBe(true);
  });
});
