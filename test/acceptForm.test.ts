import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { criteriaOf } from '../src/evidenceItems';
import { acceptForm, placeOf } from '../src/services/acceptForm';
import { createRequest, getRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import { AGENT, COVERS, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1440: the acceptance form asks for one field per piece of information. */

type Raw = { prepare: (sql: string) => { run: (...a: unknown[]) => unknown } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const on = (env: Env, key: string, mode = 'refuse') => setSetting(env, key, mode, new Date().toISOString());
const WORK = { solution: 'Thêm phiếu món sau phiếu tổng.', result: 'In ra 1 phiếu tổng và 3 phiếu món.' };
const VERIFY = `Nơi kiểm tra: máy POS quầy 2\nĐã in thử 1 order 3 món, ra đủ 4 phiếu.${COVERS}`;

async function deliveredRequest(env: Env): Promise<number> {
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, FEATURE, { ownerDirect: true });
  await act(agent, made.id, 'start');
  await act(agent, made.id, 'deliver', WORK);
  // A verified owner-direct delivery closes at once; the verification is written after it so the request waits.
  raw(env).prepare('UPDATE requests SET verification = ? WHERE id = ?').run(VERIFY, made.id);
  return made.id;
}

function storeFailingCheck(env: Env, id: number): void {
  const verdict = JSON.stringify({
    criteria: [
      { criterion: 'A', status: 'met', evidence: 'x', needed: '', provider: 'team', clear: true },
      { criterion: 'Có ảnh phiếu in', status: 'not_met', evidence: 'x', needed: 'Ảnh phiếu in thử.', provider: 'team', clear: true },
    ],
    summary: 's',
  });
  raw(env).prepare(`INSERT INTO accept_checks (request_id, delivered_at, state, verdict_json, created_at)
    SELECT id, delivered_at, 'fail', ?, '2026-11-27T00:00:00Z' FROM requests WHERE id = ?`).run(verdict, id);
}

describe('the acceptance form', () => {
  it('reads the place named in the verification', () => {
    expect(placeOf('Đã thử.\nNơi kiểm tra: máy POS quầy 2\nỔn.')).toBe('máy POS quầy 2');
    expect(placeOf('Noi kiem tra: bep chinh')).toBe('bep chinh');
    expect(placeOf('https://demo.test/orders')).toBe('');
  });

  it('asks for every criterion and shows the place and the gathered evidence', async () => {
    const env = testEnv();
    const id = await deliveredRequest(env);
    const form = await acceptForm(ctxOf(env, PARTNER), id);
    expect(form.criteria).toEqual(criteriaOf(FEATURE.acceptance_criteria));
    expect(form.criteria.length).toBeGreaterThan(1);
    expect(form.place).toBe('máy POS quầy 2');
    expect(form.open_lines).toEqual([]);
    expect(form.no_verdict).toBe(false);
    expect(form.evidence.items.map((i) => i.key)).toEqual(['code', 'deploy', 'canary', 'tests', 'work_log', 'ai_check']);
    expect(form.evidence.complete).toBe(false);
    expect(form.evidence_accept).toBe(true);
    // Reading the form stores nothing.
    expect((await getRequest(ctxOf(env, OWNER), id)).auto_evidence).toBeNull();
  });

  it('asks a reason for each AI line still open, and the accept takes them as waivers', async () => {
    const env = testEnv();
    await on(env, 'accept_ai_gate');
    const id = await deliveredRequest(env);
    storeFailingCheck(env, id);
    const partner = ctxOf(env, PARTNER);
    const form = await acceptForm(partner, id);
    expect(form.ai_gate).toBe('refuse');
    expect(form.open_lines).toEqual([{ line: 2, criterion: 'Có ảnh phiếu in', needed: 'Ảnh phiếu in thử.' }]);
    await expect(act(partner, id, 'accept', { note: 'Đã thử tại quầy.' })).rejects.toThrow(/dòng 2/);
    const waivers = form.open_lines.map((l) => ({ line: l.line, reason: 'Đã xem phiếu in tận mắt tại quầy.' }));
    expect((await act(partner, id, 'accept', { note: 'Đã thử tại quầy.', waivers })).status).toBe('accepted');
  });

  it('shows a pending partner_check only while its gate is on', async () => {
    const env = testEnv();
    const id = await deliveredRequest(env);
    raw(env).prepare("UPDATE requests SET partner_check = 'Bếp in thử 1 order tại cửa hàng.' WHERE id = ?").run(id);
    expect((await acceptForm(ctxOf(env, PARTNER), id)).partner_check).toBe('');
    await on(env, 'partner_check_gate');
    const form = await acceptForm(ctxOf(env, PARTNER), id);
    expect(form).toMatchObject({ partner_check: 'Bếp in thử 1 order tại cửa hàng.', partner_gate: 'refuse', reason_min: 10 });
  });

  it('is refused for a request that does not wait for acceptance', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, AGENT), FEATURE, { ownerDirect: true });
    await expect(acceptForm(ctxOf(env, OWNER), made.id)).rejects.toThrow(/đã bàn giao/);
  });
});
