import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { listAcceptanceBlockers } from '../src/services/acceptBlockers';
import { runAcceptanceSweep, SWEEP_KEY, SWEEP_LIMIT_KEY } from '../src/services/acceptSweep';
import { waiveAcceptance } from '../src/services/acceptWaiver';
import { addComment, confirmDelivery } from '../src/services/workflow';
import { getRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { AGENT, COVERS, OWNER, PARTNER, ctxOf, testEnv } from './d1';
import { delivered, raw } from './acceptKit';

// RT-1473: owner waiver of acceptance lines, the sweep that accepts met-or-waived deliveries, the blocker report.

const set = (env: Env, key: string, value: string) => setSetting(env, key, value, new Date().toISOString());
const agent = (env: Env) => ctxOf(env, AGENT);
const VERIFY = 'Nơi kiểm tra: https://demo-pos.test/orders -> thấy phiếu' + COVERS;
const REASON = 'Chủ dự án đã xem thực tế, chấp nhận không cần ảnh';

function storeCheck(env: Env, id: number, state: string, lines: Array<{ criterion: string; status: string; needed?: string }>): number {
  const verdict = JSON.stringify({ criteria: lines.map((l) => ({ criterion: l.criterion, status: l.status, evidence: 'x', needed: l.needed ?? '', provider: 'team', clear: true })), summary: 's' });
  raw(env).prepare(`INSERT INTO accept_checks (request_id, delivered_at, state, verdict_json, created_at)
    SELECT id, delivered_at, ?, ?, '2026-11-27T00:00:00Z' FROM requests WHERE id = ?`).run(state, verdict, id);
  return (raw(env).prepare('SELECT MAX(id) AS id FROM accept_checks WHERE request_id = ?').get(id) as { id: number }).id;
}
const status = async (env: Env, id: number) => (await getRequest(ctxOf(env, OWNER), id)).status;
const kinds = async (env: Env, id: number) => (await getRequest(ctxOf(env, OWNER), id)).events.map((e) => e.kind);

describe('waive_acceptance_line', () => {
  it('refuses without a ground of the project owner', async () => {
    const env = testEnv();
    const id = await delivered(env);
    storeCheck(env, id, 'fail', [{ criterion: 'Có công tắc', status: 'not_met', needed: 'Ảnh' }]);
    await expect(waiveAcceptance(agent(env), id, { line: 1, reason: REASON })).rejects.toMatchObject({ code: 'NO_OWNER_BASIS' });
    await expect(waiveAcceptance(agent(env), id, { line: 1, reason: 'ngắn' })).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('with owner mode running: stores the waiver, audits it, and confirm_delivery closes naming the waived line', async () => {
    const env = testEnv();
    await set(env, 'ai_owner_mode_until', new Date(Date.now() + 3600_000).toISOString());
    await set(env, 'accept_ai_gate', 'refuse');
    const id = await delivered(env);
    storeCheck(env, id, 'fail', [{ criterion: 'Đã đạt', status: 'met' }, { criterion: 'Có công tắc', status: 'not_met', needed: 'Ảnh' }]);
    await expect(confirmDelivery(agent(env), id, { verification: VERIFY })).rejects.toMatchObject({ code: 'INVALID' });
    await waiveAcceptance(agent(env), id, { line: 2, reason: REASON });
    expect(await kinds(env, id)).toContain('acceptance_waived');
    expect(raw(env).prepare('SELECT basis, line FROM acceptance_waivers WHERE request_id = ?').all(id)).toEqual([{ basis: 'owner_mode', line: 2 }]);
    await confirmDelivery(agent(env), id, { verification: VERIFY });
    const done = await getRequest(ctxOf(env, OWNER), id);
    expect(done.status).toBe('accepted');
    expect(String(done.verification)).toContain('Dòng được miễn trừ');
    expect(String(done.verification)).toContain('Có công tắc');
  });

  it('with owner mode expired needs an owner comment that accepts', async () => {
    const env = testEnv();
    await set(env, 'ai_owner_mode_until', new Date(Date.now() - 1000).toISOString());
    const id = await delivered(env);
    storeCheck(env, id, 'fail', [{ criterion: 'Có công tắc', status: 'not_met', needed: 'Ảnh' }]);
    await addComment(ctxOf(env, PARTNER), id, { body: 'Mình chấp nhận nhé' });
    await addComment(ctxOf(env, OWNER), id, { body: 'Ok tiếp tục' });
    await addComment(ctxOf(env, OWNER), id, { body: 'Tôi chấp nhận dòng này không cần ảnh' });
    const ids = (raw(env).prepare("SELECT id, author_kind FROM comments WHERE request_id = ? ORDER BY id").all(id) as Array<{ id: number; author_kind: string }>);
    const partner = ids.find((c) => c.author_kind === 'partner')!.id;
    const plain = ids.filter((c) => c.author_kind === 'owner')[0]!.id;
    const ok = ids.filter((c) => c.author_kind === 'owner')[1]!.id;
    await expect(waiveAcceptance(agent(env), id, { line: 1, reason: REASON, basis_comment_id: partner })).rejects.toMatchObject({ code: 'NO_OWNER_BASIS' });
    await expect(waiveAcceptance(agent(env), id, { line: 1, reason: REASON, basis_comment_id: plain })).rejects.toMatchObject({ code: 'NO_OWNER_BASIS' });
    await waiveAcceptance(agent(env), id, { line: 1, reason: REASON, basis_comment_id: ok });
    expect(raw(env).prepare('SELECT basis, basis_ref FROM acceptance_waivers').all()).toEqual([{ basis: 'owner_comment', basis_ref: String(ok) }]);
  });

  it('never waives law, money, customer data lines or an owner_hold request', async () => {
    const env = testEnv();
    await set(env, 'ai_owner_mode_until', new Date(Date.now() + 3600_000).toISOString());
    const id = await delivered(env);
    storeCheck(env, id, 'fail', [{ criterion: 'Hoàn tiền đúng cho khách', status: 'not_met', needed: 'Ảnh' }, { criterion: 'Có công tắc', status: 'not_met', needed: 'Ảnh' }]);
    await expect(waiveAcceptance(agent(env), id, { line: 1, reason: REASON })).rejects.toMatchObject({ code: 'WAIVER_FORBIDDEN' });
    raw(env).prepare('UPDATE requests SET owner_hold = 1 WHERE id = ?').run(id);
    await expect(waiveAcceptance(agent(env), id, { line: 2, reason: REASON })).rejects.toMatchObject({ code: 'WAIVER_FORBIDDEN' });
    const [report] = await listAcceptanceBlockers(env);
    expect(report!.blockers.find((b) => b.line === 1)).toMatchObject({ kind: 'gate_line', waivable: false });
  });

  it('waives the partner_check part so the system may accept', async () => {
    const env = testEnv();
    await set(env, 'ai_owner_mode_until', new Date(Date.now() + 3600_000).toISOString());
    const id = await delivered(env);
    storeCheck(env, id, 'pass', [{ criterion: 'A', status: 'met' }]);
    raw(env).prepare("UPDATE requests SET partner_check = 'In thử ở bếp' WHERE id = ?").run(id);
    expect((await listAcceptanceBlockers(env))[0]!.blockers.map((b) => b.kind)).toEqual(['partner_check']);
    await waiveAcceptance(agent(env), id, { partner_check: true, reason: REASON });
    const run = await runAcceptanceSweep(env, Date.now());
    expect(run).toMatchObject({ accepted: 1 });
    expect(await status(env, id)).toBe('accepted');
  });
});

describe('acceptance sweep', () => {
  it('accepts a delivery whose lines are all met, and records exact reasons for the rest, once', async () => {
    const env = testEnv();
    const good = await delivered(env);
    const bad = await delivered(env);
    storeCheck(env, good, 'pass', [{ criterion: 'A', status: 'met' }]);
    storeCheck(env, bad, 'fail', [{ criterion: 'Có công tắc', status: 'not_met', needed: 'Ảnh phiếu' }]);
    const run = await runAcceptanceSweep(env, Date.now());
    expect(run).toMatchObject({ considered: 2, accepted: 1, blocked: 1 });
    expect(await status(env, good)).toBe('accepted');
    expect(await status(env, bad)).toBe('delivered');
    await runAcceptanceSweep(env, Date.now());
    const blocked = (await getRequest(ctxOf(env, OWNER), bad)).events.filter((e) => e.kind === 'acceptance_sweep_blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]!.detail).toContain('Dòng 1 "Có công tắc"');
  });

  it('honours the off switch and the per-round limit with a rotating cursor', async () => {
    const env = testEnv();
    const ids = [await delivered(env), await delivered(env), await delivered(env)];
    for (const id of ids) storeCheck(env, id, 'fail', [{ criterion: 'X', status: 'not_met', needed: 'n' }]);
    await set(env, SWEEP_KEY, 'off');
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ skipped: 'off', considered: 0 });
    await set(env, SWEEP_KEY, 'on');
    await set(env, SWEEP_LIMIT_KEY, '2');
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ considered: 2 });
    await runAcceptanceSweep(env, Date.now());
    const sweptThird = (await getRequest(ctxOf(env, OWNER), ids[2]!)).events.some((e) => e.kind === 'acceptance_sweep_blocked');
    expect(sweptThird).toBe(true);
  });
});
