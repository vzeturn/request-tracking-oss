import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { runAcceptanceSweep } from '../src/services/acceptSweep';
import { THRESHOLDS_KEY } from '../src/services/autonomyThresholds';
import { runProxyWatch, WATCH_DONE_EVENT, WATCH_EVENT, WATCH_REOPENED_EVENT } from '../src/services/proxyWatch';
import { createRequest, getRequest } from '../src/services/requests';
import { SELF_ACCEPTED_EVENT, SELF_ASKED_EVENT, SELF_TO_PARTNER_EVENT } from '../src/services/selfAccept';
import { SELF_ACCEPT_OPTIONS } from '../src/services/selfAcceptPlan';
import { setSetting } from '../src/services/settings';
import { act, addComment } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf } from './d1';
import { delivered, loopEnv, raw } from './acceptKit';
import { OWNER_THRESHOLDS } from './thresholdsKit';

// RT-1598 (ADR 0167): under the owner's thresholds the hub accepts device lines itself with a post-release watch,
// sends lines only the filing partner can give to that partner, and keeps the owner for law, money and customer data.

const set = (env: Env, key: string, value: string) => setSetting(env, key, value, new Date().toISOString());
const ownerMode = (env: Env) => set(env, 'ai_owner_mode_until', new Date(Date.now() + 3600_000).toISOString());
const thresholds = (env: Env) => set(env, THRESHOLDS_KEY, OWNER_THRESHOLDS);
const SHA = 'a1b2c3d4e5f6';
const DAY = 86_400_000;
const tick = () => new Promise((r) => setTimeout(r, 5));

interface Line { criterion: string; status: string; needed?: string; provider?: string }
function storeCheck(env: Env, id: number, lines: Line[]): void {
  const verdict = JSON.stringify({ criteria: lines.map((l) => ({ criterion: l.criterion, status: l.status, evidence: 'x', needed: l.needed ?? '', provider: l.provider ?? 'team', clear: true })), summary: 's' });
  raw(env).prepare(`INSERT INTO accept_checks (request_id, delivered_at, state, verdict_json, created_at)
    SELECT id, delivered_at, 'missing_evidence', ?, '2026-11-27T00:00:00Z' FROM requests WHERE id = ?`).run(verdict, id);
}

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

/** A request the owner filed, approved, started and delivered. */
async function ownerDelivered(env: Env): Promise<number> {
  const created = await createRequest(ctxOf(env, OWNER), FEATURE);
  if (created.status === 'submitted') await act(ctxOf(env, OWNER), created.id, 'approve', {});
  await act(ctxOf(env, AGENT), created.id, 'start', {});
  await act(ctxOf(env, AGENT), created.id, 'deliver', { solution: 'Thêm phiếu món.', result: 'In ra 3 phiếu món.' });
  return created.id;
}

const read = (env: Env, id: number) => getRequest(ctxOf(env, OWNER), id);
const kinds = async (env: Env, id: number) => (await read(env, id)).events.map((e) => e.kind);
const MET: Line = { criterion: 'Đã đạt', status: 'met' };
const SITE: Line = { criterion: 'In thử trên máy in tại quán', status: 'needs_evidence', needed: 'Ảnh phiếu in tại quán' };
const PARTNER_LINE: Line = { criterion: 'Màu nút đúng ý bên gửi', status: 'needs_evidence', needed: 'Bên gửi xác nhận', provider: 'partner' };

async function siteAccepted(env: Env): Promise<number> {
  await ownerMode(env);
  await thresholds(env);
  const id = await delivered(env);
  prove(env, id);
  storeCheck(env, id, [MET, SITE]);
  expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ accepted: 1, self_accepted: 1, asked: 0 });
  return id;
}

describe('the hub as owner proxy in the acceptance sweep', () => {
  it('accepts a device line with the evidence at hand and starts a 7-day watch with auto-reopen', async () => {
    const env = loopEnv();
    const id = await siteAccepted(env);
    const done = await read(env, id);
    expect(done).toMatchObject({ status: 'accepted', waiting_on: '' });
    const note = done.comments.map((c) => c.body).join('\n');
    expect(note).toContain('Nghiệm thu theo owner mode với bằng chứng hiện có + theo dõi sau phát hành 7 ngày');
    expect(raw(env).prepare('SELECT basis, line FROM acceptance_waivers WHERE request_id = ?').all(id)).toEqual([{ basis: 'owner_mode', line: 2 }]);
    const watch = done.events.find((e) => e.kind === WATCH_EVENT);
    expect(watch?.detail).toMatch(/^Theo dõi sau phát hành 7 ngày đến .+, tự mở lại khi có vấn đề \(RT-1598\): dòng 2$/);
    expect(done.events.map((e) => e.kind)).toContain(SELF_ACCEPTED_EVENT);
    expect(done.events.map((e) => e.kind)).not.toContain(SELF_ASKED_EVENT);
  });

  it('sends a line only the filing partner can give to the partner, never to the owner, once', async () => {
    const env = loopEnv();
    await ownerMode(env);
    await thresholds(env);
    const id = await delivered(env);
    prove(env, id);
    storeCheck(env, id, [MET, PARTNER_LINE]);
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ accepted: 0, to_partner: 1, asked: 0 });
    const waiting = await read(env, id);
    expect(waiting).toMatchObject({ status: 'delivered', waiting_on: 'partner', waiting_options: [] });
    expect(waiting.waiting_note).toContain('chỉ bên gửi yêu cầu xác nhận được');
    expect(waiting.waiting_note).toContain('Màu nút đúng ý bên gửi');
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ to_partner: 0, asked: 0 });
    expect((await kinds(env, id)).filter((k) => k === SELF_TO_PARTNER_EVENT)).toHaveLength(1);
  });

  it('proxies a partner line on a request the owner filed: nobody else to ask, so the hub accepts with a watch', async () => {
    const env = loopEnv();
    await ownerMode(env);
    await thresholds(env);
    const id = await ownerDelivered(env);
    prove(env, id);
    storeCheck(env, id, [PARTNER_LINE]);
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ accepted: 1, to_partner: 0 });
    expect(await kinds(env, id)).toContain(WATCH_EVENT);
  });

  it('keeps a law, money or customer-data line for the owner even under the thresholds', async () => {
    const env = loopEnv();
    await ownerMode(env);
    await thresholds(env);
    const id = await delivered(env);
    prove(env, id);
    storeCheck(env, id, [{ ...SITE, criterion: 'Hoàn tiền đúng cho khách thật tại quán' }]);
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ accepted: 0, asked: 1 });
    expect(await read(env, id)).toMatchObject({ status: 'delivered', waiting_on: 'owner', waiting_options: [...SELF_ACCEPT_OPTIONS] });
  });

  it('takes a real-data line on a masked read, a demo check, or complete evidence in the development phase (RT-1624)', async () => {
    const FOLIO: Line = { criterion: 'Đối chiếu hoá đơn minibar trên folio thật của khách', status: 'needs_evidence', needed: 'Ảnh folio' };
    const start = async (over: Record<string, unknown> = {}) => {
      const env = loopEnv();
      await ownerMode(env);
      await set(env, THRESHOLDS_KEY, JSON.stringify({ ...JSON.parse(OWNER_THRESHOLDS), ...over }));
      const id = await delivered(env);
      prove(env, id);
      storeCheck(env, id, [MET, FOLIO]);
      return { env, id };
    };
    const logRead = (env: Env, id: number, outcome: string) => raw(env).prepare(
      "INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, outcome, created_at) VALUES (?, 'accept_read_project_tool', 'pad-order:folio_lookup', 'accept', ?, ?)",
    ).run(id, outcome, new Date().toISOString());
    const waivers = (env: Env, id: number) => raw(env).prepare('SELECT reason, basis FROM acceptance_waivers WHERE request_id = ?').all(id) as Array<{ reason: string; basis: string }>;

    // a read that was only let through or refused is not evidence
    const a = await start();
    logRead(a.env, a.id, 'allowed');
    logRead(a.env, a.id, 'not_allowed');
    expect(await runAcceptanceSweep(a.env, Date.now())).toMatchObject({ accepted: 0, asked: 1 });

    const b = await start();
    logRead(b.env, b.id, 'read');
    expect(await runAcceptanceSweep(b.env, Date.now())).toMatchObject({ accepted: 1, self_accepted: 1, asked: 0 });
    expect(await read(b.env, b.id)).toMatchObject({ status: 'accepted' });
    expect(await kinds(b.env, b.id)).toContain(WATCH_EVENT);
    expect(waivers(b.env, b.id)).toHaveLength(1);
    expect(waivers(b.env, b.id)[0]).toMatchObject({ basis: 'owner_mode' });
    expect(waivers(b.env, b.id)[0]!.reason).toContain('RT-1624');
    expect(waivers(b.env, b.id)[0]!.reason).toContain('đã che');

    // the demo: a registered, enabled demo entry and a delivery that says the check ran there
    const c = await start();
    raw(c.env).prepare("INSERT INTO project_demos (project_id, spec, read_only, enabled, updated_by, updated_at) SELECT project_id, '{}', 1, 1, 'owner', ? FROM requests WHERE id = ?").run(new Date().toISOString(), c.id);
    expect(await runAcceptanceSweep(c.env, Date.now())).toMatchObject({ accepted: 0, asked: 1 });
    raw(c.env).prepare("UPDATE requests SET verification = '1. Folio minibar: kiểm trên tenant demo, tổng khớp.' WHERE id = ?").run(c.id);
    expect(await runAcceptanceSweep(c.env, Date.now())).toMatchObject({ accepted: 1, self_accepted: 1 });

    // development phase: complete evidence is enough, at once; another project's list does not count
    const e = await start({ real_data_lines: 'self_accept_when_evidence_ready', dev_phase_projects: 'some-other-project' });
    expect(await runAcceptanceSweep(e.env, Date.now())).toMatchObject({ accepted: 0, asked: 1 });
    const f = await start({ real_data_lines: 'self_accept_when_evidence_ready' });
    expect(await runAcceptanceSweep(f.env, Date.now())).toMatchObject({ accepted: 1, self_accepted: 1, asked: 0 });
    expect(waivers(f.env, f.id)[0]!.reason).toContain('giai đoạn phát triển');
    expect(await kinds(f.env, f.id)).toContain(WATCH_EVENT);

    // identity papers stay the owner's even in the development phase with a masked read
    const d = await start({ real_data_lines: 'self_accept_when_evidence_ready' });
    raw(d.env).prepare('DELETE FROM accept_checks WHERE request_id = ?').run(d.id);
    storeCheck(d.env, d.id, [{ ...FOLIO, criterion: 'Xem CCCD của khách thật trên folio' }]);
    logRead(d.env, d.id, 'read');
    expect(await runAcceptanceSweep(d.env, Date.now())).toMatchObject({ accepted: 0, asked: 1 });
    expect(await read(d.env, d.id)).toMatchObject({ status: 'delivered', waiting_on: 'owner' });
  });

  it('re-plans its own question asked before the thresholds were set, and accepts it', async () => {
    const env = loopEnv();
    await ownerMode(env);
    const id = await delivered(env);
    prove(env, id);
    storeCheck(env, id, [SITE]);
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ asked: 1 });
    expect((await read(env, id)).waiting_on).toBe('owner');
    await thresholds(env);
    expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ accepted: 1, self_accepted: 1 });
    expect(await read(env, id)).toMatchObject({ status: 'accepted', waiting_on: '', waiting_options: [] });
  });

  it('without the thresholds (or with an invalid setting) behaves as before: one question for the owner', async () => {
    for (const value of ['', '{not json']) {
      const env = loopEnv();
      await ownerMode(env);
      if (value) await set(env, THRESHOLDS_KEY, value);
      const id = await delivered(env);
      prove(env, id);
      storeCheck(env, id, [SITE]);
      expect(await runAcceptanceSweep(env, Date.now())).toMatchObject({ accepted: 0, asked: 1, to_partner: 0 });
      expect(await kinds(env, id)).not.toContain(WATCH_EVENT);
    }
  });
});

describe('the post-release watch behind a threshold acceptance', () => {
  it('reopens on a partner comment that reports a problem, and the hub approves it again in owner mode', async () => {
    const env = loopEnv();
    const id = await siteAccepted(env);
    await tick();
    await addComment(ctxOf(env, PARTNER), id, { body: 'Máy in ở quán vẫn không in phiếu món.' });
    expect(await runProxyWatch(env, Date.now() + 1000)).toMatchObject({ reopened: 1 });
    const back = await read(env, id);
    expect(back.status).toBe('approved');
    expect(back.events.map((e) => e.kind)).toEqual(expect.arrayContaining(['action:reopen', WATCH_REOPENED_EVENT]));
    expect(back.events.find((e) => e.kind === WATCH_REOPENED_EVENT)?.detail).toContain('Máy in ở quán vẫn không in phiếu món.');
    expect(await runProxyWatch(env, Date.now() + 2000)).toMatchObject({ checked: 0 });
  });

  it('reopens on a regressed post-release watch', async () => {
    const env = loopEnv();
    const id = await siteAccepted(env);
    await tick();
    raw(env).prepare("UPDATE post_release_watch SET state = 'regressed', last_checked_at = ? WHERE request_id = ?").run(new Date().toISOString(), id);
    expect(await runProxyWatch(env, Date.now() + 1000)).toMatchObject({ reopened: 1 });
    expect(await kinds(env, id)).toContain(WATCH_REOPENED_EVENT);
  });

  it('ignores a thank-you, and ends quietly at the watch date', async () => {
    const env = loopEnv();
    const id = await siteAccepted(env);
    await tick();
    await addComment(ctxOf(env, PARTNER), id, { body: 'Cảm ơn, ok rồi' });
    expect(await runProxyWatch(env, Date.now() + 1000)).toMatchObject({ checked: 1, reopened: 0, done: 0 });
    expect(await runProxyWatch(env, Date.now() + 8 * DAY)).toMatchObject({ reopened: 0, done: 1 });
    const after = await read(env, id);
    expect(after.status).toBe('accepted');
    expect(after.events.map((e) => e.kind)).toContain(WATCH_DONE_EVENT);
    expect(await runProxyWatch(env, Date.now() + 9 * DAY)).toMatchObject({ checked: 0 });
  });
});
