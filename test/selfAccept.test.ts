import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { runAcceptanceSweep } from '../src/services/acceptSweep';
import { getRequest } from '../src/services/requests';
import { SELF_ACCEPT_KEY, SELF_ASKED_EVENT, SELF_ACCEPTED_EVENT, SELF_EVIDENCE_EVENT } from '../src/services/selfAccept';
import { SELF_ACCEPT_OPTIONS, planSelfAccept, type PlanLine } from '../src/services/selfAcceptPlan';
import { setSetting } from '../src/services/settings';
import { answerOption } from '../src/services/workflow';
import { OWNER, PARTNER, ctxOf } from './d1';
import { delivered, fakeClient, loopEnv, raw, reply } from './acceptKit';

// RT-1521 (ADR 0161): the hub accepts on its own what it can check, and asks the owner one tap for the rest.

const set = (env: Env, key: string, value: string) => setSetting(env, key, value, new Date().toISOString());
const ownerMode = (env: Env) => set(env, 'ai_owner_mode_until', new Date(Date.now() + 3600_000).toISOString());
const SHA = 'a1b2c3d4e5f6';

interface Line { criterion: string; status: string; needed?: string; provider?: string }
function storeCheck(env: Env, id: number, state: string, lines: Line[]): void {
  const verdict = JSON.stringify({ criteria: lines.map((l) => ({ criterion: l.criterion, status: l.status, evidence: 'x', needed: l.needed ?? '', provider: l.provider ?? 'team', clear: true })), summary: 's' });
  raw(env).prepare(`INSERT INTO accept_checks (request_id, delivered_at, state, verdict_json, created_at)
    SELECT id, delivered_at, ?, ?, '2026-11-27T00:00:00Z' FROM requests WHERE id = ?`).run(state, verdict, id);
}

/** What the hub gathers by itself for a code change: a deploy linked to the request, a healthy watch, tests, a work log. */
function prove(env: Env, id: number): void {
  const at = new Date().toISOString();
  raw(env).prepare(`INSERT INTO evidence_bundles (id, kind, project_id, commit_sha, digest, key_id, r2_key, created_by, created_at)
    VALUES (?, 'deploy', 'pad-order', ?, 'd', 'k', 'r', 'agent', ?)`).run(`b-${id}`, SHA, at);
  raw(env).prepare('INSERT INTO evidence_links (bundle_id, request_id) VALUES (?, ?)').run(`b-${id}`, id);
  raw(env).prepare(`INSERT INTO post_release_watch (request_id, project_id, deploy_ref, state, window_minutes, release_at, started_at, expires_at)
    VALUES (?, 'pad-order', ?, 'healthy', 30, ?, ?, ?)`).run(id, SHA, at, at, at);
  raw(env).prepare('UPDATE requests SET test_report = ? WHERE id = ?').run(JSON.stringify({ command: 'pnpm test', passed: 8, failed: 0 }), id);
  raw(env).prepare(`INSERT INTO work_logs (request_id, project_id, month, kind, description, hours, amount_vnd, created_by, created_at)
    VALUES (?, 'pad-order', '2026-11', 'labor', 'Làm phiếu món', 2, 0, 'agent', ?)`).run(id, at);
}

const read = (env: Env, id: number) => getRequest(ctxOf(env, OWNER), id);
const kinds = async (env: Env, id: number) => (await read(env, id)).events.map((e) => e.kind);
const GAP: Line = { criterion: 'Có bản phát hành chạy ổn', status: 'needs_evidence', needed: 'Mã bản phát hành và theo dõi sau phát hành' };

const line = (over: Partial<PlanLine>): PlanLine => ({ line: 1, criterion: 'Có công tắc', needed: 'Ảnh', status: 'needs_evidence', provider: 'team', ...over });
const plan = (over: Partial<Parameters<typeof planSelfAccept>[0]>) =>
  planSelfAccept({ lines: [], partnerCheck: '', evidenceReady: true, hasVerdict: true, ownerMode: true, extra: [], ...over });

describe('the self-accept plan', () => {
  it('accepts a team evidence gap when the gathered evidence is complete and owner mode runs', () => {
    expect(plan({ lines: [line({})] })).toMatchObject({ action: 'accept', auto: [{ line: 1 }], human: [] });
  });

  it('never takes a law, money or customer-data line, whatever the evidence', () => {
    const p = plan({ lines: [line({ criterion: 'Hoàn tiền đúng cho khách' }), line({ line: 2 })] });
    expect(p.action).toBe('ask_owner');
    expect(p.human.map((h) => [h.line, h.why])).toEqual([[1, 'sensitive']]);
  });

  it('leaves to people what only people can give', () => {
    const p = plan({ lines: [
      line({ line: 1, status: 'not_met' }), line({ line: 2, provider: 'partner' }), line({ line: 3, provider: 'owner' }),
      line({ line: 4, criterion: 'In thử trên máy in tại quán' }),
    ] });
    expect(p.action).toBe('ask_owner');
    expect(p.human.map((h) => h.why)).toEqual(['not_met', 'partner', 'owner', 'site']);
    expect(plan({ lines: [line({})], evidenceReady: false }).human.map((h) => h.why)).toEqual(['evidence']);
  });

  it('takes a partner_check the AI hub is named to do, never one for a person on site', () => {
    expect(plan({ partnerCheck: 'AI hub: mở trang demo và xem phiếu món' })).toMatchObject({ action: 'accept', partner: 'auto' });
    expect(plan({ partnerCheck: 'AI hub: mở trang demo', hasVerdict: false }).partner).toBe('human');
    expect(plan({ partnerCheck: 'Anh An in thử ở bếp tại quán' })).toMatchObject({ action: 'ask_owner', partner: 'human' });
    expect(plan({ partnerCheck: 'AI hub: đối chiếu hoá đơn' }).partner).toBe('sensitive');
  });

  it('asks the owner for everything once owner mode has expired, and for blockers outside the lines', () => {
    expect(plan({ lines: [line({})], ownerMode: false })).toMatchObject({ action: 'ask_owner', human: [{ why: 'owner_mode' }] });
    expect(plan({ lines: [line({})], extra: ['Bên yêu cầu đã phản hồi sau bàn giao'] }).action).toBe('ask_owner');
  });
});

describe('self-accept in the acceptance sweep', () => {
  it('waives the gap on the owner-mode ground and accepts, naming why', async () => {
    const env = loopEnv();
    await ownerMode(env);
    const id = await delivered(env);
    prove(env, id);
    storeCheck(env, id, 'missing_evidence', [{ criterion: 'Đã đạt', status: 'met' }, GAP]);
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ accepted: 1, self_accepted: 1 });
    const done = await read(env, id);
    expect(done.status).toBe('accepted');
    expect(await kinds(env, id)).toContain(SELF_ACCEPTED_EVENT);
    expect(raw(env).prepare('SELECT basis, line FROM acceptance_waivers WHERE request_id = ?').all(id)).toEqual([{ basis: 'owner_mode', line: 2 }]);
  });

  it('never accepts a sensitive line or an owner_hold request by itself: one one-tap question instead', async () => {
    const env = loopEnv();
    await ownerMode(env);
    const money = await delivered(env);
    const held = await delivered(env);
    for (const id of [money, held]) prove(env, id);
    storeCheck(env, money, 'missing_evidence', [{ ...GAP, criterion: 'Hoàn tiền đúng cho khách' }]);
    storeCheck(env, held, 'missing_evidence', [GAP]);
    raw(env).prepare('UPDATE requests SET owner_hold = 1 WHERE id = ?').run(held);
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ accepted: 0, asked: 1 });
    const asked = await read(env, money);
    expect(asked).toMatchObject({ status: 'delivered', waiting_on: 'owner', waiting_options: [...SELF_ACCEPT_OPTIONS] });
    expect(asked.waiting_note).toContain('Hoàn tiền đúng cho khách');
    expect(await read(env, held)).toMatchObject({ status: 'delivered', waiting_on: '' });
    await runAcceptanceSweep(env, Date.now());
    expect((await kinds(env, money)).filter((k) => k === SELF_ASKED_EVENT)).toHaveLength(1);
  });

  it('turns a plain owner hold of the AI check into the one-tap question', async () => {
    const env = loopEnv();
    await ownerMode(env);
    const id = await delivered(env);
    prove(env, id);
    storeCheck(env, id, 'missing_evidence', [{ ...GAP, provider: 'owner' }]);
    raw(env).prepare("UPDATE requests SET waiting_on = 'owner', waiting_note = 'AI chờ chủ' WHERE id = ?").run(id);
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ asked: 1 });
    expect((await read(env, id)).waiting_options).toEqual([...SELF_ACCEPT_OPTIONS]);
  });

  it('the owner taps once: accept closes in the owner\'s name, reopen sends it back, look keeps it', async () => {
    const env = loopEnv();
    const ids = [await delivered(env), await delivered(env), await delivered(env)];
    for (const id of ids) storeCheck(env, id, 'missing_evidence', [{ ...GAP, criterion: 'In thử trên máy in tại quán', provider: 'partner' }]);
    await runAcceptanceSweep(env, Date.now());
    await expect(answerOption(ctxOf(env, PARTNER), ids[0]!, 0)).rejects.toMatchObject({ status: 403 });
    const accepted = await answerOption(ctxOf(env, OWNER), ids[0]!, 0);
    expect(accepted).toMatchObject({ status: 'accepted', waiting_on: '' });
    const reopened = await answerOption(ctxOf(env, OWNER), ids[1]!, 1);
    expect(reopened.status).not.toBe('delivered');
    expect(reopened.events.map((e) => e.kind)).toContain('action:reopen');
    const kept = await answerOption(ctxOf(env, OWNER), ids[2]!, 2);
    expect(kept).toMatchObject({ status: 'delivered', waiting_on: '', waiting_options: [] });
    await runAcceptanceSweep(env, Date.now());
    expect((await read(env, ids[2]!)).waiting_on).toBe('');
  });

  it('posts the gathered evidence and re-runs the AI check once per delivery when the evidence came after it', async () => {
    const env = loopEnv();
    await ownerMode(env);
    const id = await delivered(env);
    prove(env, id);
    storeCheck(env, id, 'missing_evidence', [GAP]);
    const { client, calls } = fakeClient([reply([{ status: 'met' }])]);
    await runAcceptanceSweep(env, Date.now(), { client });
    expect(calls).toHaveLength(1);
    const after = await read(env, id);
    expect(after.comments.some((c) => c.body.startsWith('Bằng chứng tự thu'))).toBe(true);
    expect(after.events.map((e) => e.kind)).toContain(SELF_EVIDENCE_EVENT);
    await runAcceptanceSweep(env, Date.now(), { client });
    expect(calls).toHaveLength(1);
    expect((await read(env, id)).status).toBe('accepted');
  });

  it('is switched off by self_accept=off', async () => {
    const env = loopEnv();
    await ownerMode(env);
    await set(env, SELF_ACCEPT_KEY, 'off');
    const id = await delivered(env);
    prove(env, id);
    storeCheck(env, id, 'missing_evidence', [GAP]);
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ accepted: 0, self_accepted: 0, asked: 0 });
    expect(await read(env, id)).toMatchObject({ status: 'delivered', waiting_on: '' });
  });
});
