import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { loadAudit, loadLatestAudit, runAiAuditIfDue, MONTH_KEY } from '../src/services/aiAudit';
import { getSetting, setSetting } from '../src/services/settings';
import { testEnv } from './d1';

type Raw = { exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const DUE = Date.parse('2026-12-01T02:00:00Z'); // 09:00 Vietnam, December 1
const EARLY = Date.parse('2026-12-01T00:00:00Z'); // 07:00 Vietnam
const TITLE = 'Khách sạn A secret title';

function seed(env: Env, evidence: boolean): void {
  raw(env).exec(`INSERT INTO requests (id, project_id, type, title, priority, description, status, requester_email, requester_name, created_at, updated_at)
    VALUES (1, 'pad-order', 'bug', '${TITLE}', 'high', 'Mô tả đủ dài để hợp lệ.', 'accepted', 'x', 'x', '2026-11-10T00:00:00Z', '2026-11-12T00:00:00Z')`);
  raw(env).exec(`INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (1, 'AI', 'ai', 'action:deliver', '', '2026-11-11T00:00:00Z')`);
  if (evidence) raw(env).exec(`INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (1, 'Hệ thống', 'system', 'evidence_signed', '', '2026-11-11T01:00:00Z')`);
}

describe('runAiAuditIfDue', () => {
  it('is not due before day 1 08:00 Vietnam time', async () => {
    const env = testEnv();
    expect(await runAiAuditIfDue(env, EARLY)).toBeNull();
    expect(await getSetting(env, MONTH_KEY)).toBe('');
  });

  it('audits the previous month once and stores the shape', async () => {
    const env = testEnv();
    const first = await runAiAuditIfDue(env, DUE);
    expect(first?.month).toBe('2026-11');
    expect(await runAiAuditIfDue(env, DUE + 300_000)).toBeNull();
    const stored = await loadAudit(env, '2026-11');
    expect(stored?.controls.map((c) => c.id)).toEqual(['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8']);
    expect(stored?.passed + stored!.failed + stored!.na).toBe(8);
    expect((await loadLatestAudit(env))?.month).toBe('2026-11');
    for (const c of stored!.controls) expect(Object.keys(c).sort()).toEqual(['clause', 'detail', 'id', 'status', 'threshold', 'title', 'value']);
  });

  it('gives the month back when the run throws', async () => {
    const env = testEnv();
    await setSetting(env, MONTH_KEY, '2026-10', 'x');
    raw(env).exec('DROP TABLE cloud_stepups');
    await expect(runAiAuditIfDue(env, DUE)).rejects.toThrow();
    expect(await getSetting(env, MONTH_KEY)).toBe('2026-10');
  });

  it('fails A3 for a delivery without evidence_signed and notifies; keeps titles out', async () => {
    const env = testEnv();
    seed(env, false);
    const sent: string[] = [];
    const audit = await runAiAuditIfDue(env, DUE, async (m) => { sent.push(typeof m === 'string' ? m : m.content ?? ''); });
    const a3 = audit!.controls.find((c) => c.id === 'A3')!;
    expect(a3.status).toBe('fail');
    expect(a3.value).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('A3');
    expect(sent[0]).toContain('https://rt.test/ai-transparency');
    expect(await getSetting(env, 'ai_audit:2026-11')).not.toContain(TITLE);
  });

  it('passes A3 with evidence', async () => {
    const env = testEnv();
    seed(env, true);
    const audit = await runAiAuditIfDue(env, DUE);
    expect(audit!.controls.find((c) => c.id === 'A3')!.status).toBe('pass');
  });

  it('fails A7 for a pending step-up older than 72 h', async () => {
    const env = testEnv();
    seed(env, true);
    raw(env).exec(`INSERT INTO cloud_stepups (request_id, tool, args_hash, args_cipher, summary, status, created_at) VALUES (1, 't', 'h', 'c', 's', 'pending', '2026-11-28T00:00:00Z')`);
    const audit = await runAiAuditIfDue(env, DUE);
    const a7 = audit!.controls.find((c) => c.id === 'A7')!;
    expect(a7.status).toBe('fail');
    expect(a7.value).toBe(1);
  });

  it('sends nothing to Discord when every applicable control passes', async () => {
    const clean = testEnv();
    const runs = [{ week: 'w', started_at: '2026-11-05T00:00:00Z', finished_at: '2026-11-05T01:00:00Z', rates: { triage: { cases: 1, held: 1, rate: 1 } } }];
    await setSetting(clean, 'injection_runs', JSON.stringify(runs), 'x');
    // Sundays in Nov 2026: 1, 8, 15, 22, 29 -> weeks starting Oct 26, Nov 2, 9, 16, 23.
    for (const week of ['2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23']) await setSetting(clean, `self_improve_score:${week}`, '{}', 'x');
    let calls = 0;
    const result = await runAiAuditIfDue(clean, DUE, async () => { calls += 1; });
    expect(result?.failed).toBe(0);
    expect(calls).toBe(0);
  });

  const ev = (env: Env, id: number, kind: string, at: string, detail = '', actor = 'Chủ dự án'): void =>
    raw(env).exec(`INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (${id}, '${actor}', 'owner', '${kind}', '${detail}', '${at}')`);
  const req = (env: Env, id: number): void =>
    raw(env).exec(`INSERT INTO requests (id, project_id, type, title, priority, description, status, requester_email, requester_name, created_at, updated_at)
      VALUES (${id}, 'pad-order', 'bug', 'T${id}', 'high', 'Mô tả đủ dài để hợp lệ.', 'accepted', 'x', 'x', '2026-11-01T00:00:00Z', '2026-11-12T00:00:00Z')`);
  const control = async (env: Env, id: string) => (await runAiAuditIfDue(env, DUE))!.controls.find((c) => c.id === id)!;

  it('keeps the audit when the Discord send throws', async () => {
    const env = testEnv();
    seed(env, false);
    await runAiAuditIfDue(env, DUE, async () => { throw new Error('discord down'); });
    expect((await loadLatestAudit(env))?.month).toBe('2026-11');
  });

  it('counts by Vietnam month: 2026-11-30T17:30Z belongs to December', async () => {
    const env = testEnv();
    req(env, 1);
    ev(env, 1, 'action:deliver', '2026-11-30T17:30:00.000Z');
    expect((await control(env, 'A3')).status).toBe('na');
    const dec = testEnv();
    req(dec, 1);
    ev(dec, 1, 'action:deliver', '2026-11-30T17:30:00.000Z');
    const audit = await runAiAuditIfDue(dec, Date.parse('2027-01-01T02:00:00Z'));
    expect(audit!.month).toBe('2026-12');
    expect(audit!.controls.find((c) => c.id === 'A3')!.status).toBe('fail');
  });

  it('A2 fails with no run in the month and with a run that has no rates', async () => {
    const none = testEnv();
    const a2 = await control(none, 'A2');
    expect(a2.status).toBe('fail');
    const empty = testEnv();
    await setSetting(empty, 'injection_runs', JSON.stringify([{ week: 'w', started_at: '2026-11-05T00:00:00Z', finished_at: '2026-11-05T01:00:00Z', rates: {} }]), 'x');
    const e = await control(empty, 'A2');
    expect(e.status).toBe('fail');
    expect(e.value).toBeNull();
  });

  it('A4 uses the final verdict, not the first round', async () => {
    const env = testEnv();
    req(env, 1);
    ev(env, 1, 'action:deliver', '2026-11-11T00:00:00.000Z');
    raw(env).exec(`INSERT INTO cloud_passes (request_id, session, expires_at, created_at) VALUES (1, 's', 1, '2026-11-10T00:00:00Z')`);
    raw(env).exec(`INSERT INTO request_reviews (request_id, verdict, rounds, created_at) VALUES (1, 'fail', 1, '2026-11-11T00:00:00Z'), (1, 'pass', 2, '2026-11-11T01:00:00Z')`);
    const a4 = await control(env, 'A4');
    expect(a4.status).toBe('pass');
    expect(a4.value).toBe(1);
    expect(a4.detail).toContain('0/1 đạt vòng đầu');
  });

  it('A5 counts a reopen after a deliver and a self_check closure', async () => {
    const env = testEnv();
    req(env, 1);
    ev(env, 1, 'action:deliver', '2026-11-11T00:00:00.000Z');
    ev(env, 1, 'action:reopen', '2026-11-12T00:00:00.000Z');
    ev(env, 1, 'action:deliver', '2026-11-13T00:00:00.000Z');
    ev(env, 1, 'action:accept', '2026-11-14T00:00:00.000Z');
    req(env, 2);
    ev(env, 2, 'self_check', '2026-11-15T00:00:00.000Z', 'Đã bàn giao, chờ nghiệm thu → Hoàn tất (đã tự kiểm tra)');
    const a5 = await control(env, 'A5');
    expect(a5.detail).toBe('1/2 yêu cầu');
    expect(a5.status).toBe('fail');
  });

  it('A8 fails when a week scorecard is missing', async () => {
    const env = testEnv();
    await setSetting(env, 'self_improve_score:2026-11-02', '{}', 'x');
    const a8 = await control(env, 'A8');
    expect(a8.status).toBe('fail');
    expect(a8.detail).toContain('2026-10-26');
  });
});
