import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { AUTO_EVIDENCE_EVENT, buildEvidence, collectEvidence, healthVersion, loadFacts, type EvidenceFacts } from '../src/services/autoEvidence';
import { EVIDENCE_ACCEPT_EVENT, runAutoAccept } from '../src/services/autoAccept';
import { createRequest, getRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { act, addComment } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1440: evidence the hub gathers by itself, and acceptance on its own once that evidence is complete. */

type Raw = { prepare: (sql: string) => { run: (...a: unknown[]) => unknown } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const HOUR = 3_600_000;
const PR = 'https://github.com/acme/pos/pull/42';
const SHA = 'a1b2c3d4e5f6';

const FACTS: EvidenceFacts = {
  type: 'feature', text: `Đã gộp ${PR} (commit ${SHA}).`,
  deploys: [{ commit_sha: SHA, created_at: '2026-11-27T01:00:00Z' }],
  watch: { state: 'healthy', deploy_ref: SHA },
  tests: { command: 'pnpm test', passed: 12, failed: 0 },
  work: { count: 2, hours: 3 },
  ai: 'pass',
};
const states = (facts: EvidenceFacts) => Object.fromEntries(buildEvidence(facts).items.map((i) => [i.key, i.state]));

describe('the evidence the hub gathers for a delivery', () => {
  it('is complete when code, deploy, watch, tests, work log and the AI check are all there', () => {
    const built = buildEvidence(FACTS);
    expect(states(FACTS)).toEqual({ code: 'ok', deploy: 'ok', canary: 'ok', tests: 'ok', work_log: 'ok', ai_check: 'ok' });
    expect(built.complete).toBe(true);
    expect(built.items.find((i) => i.key === 'code')?.link).toBe(PR);
  });

  it('needs no code, deploy, watch or tests for work that ships no code', () => {
    const facts = { ...FACTS, type: 'question', text: 'Đã trả lời.', deploys: [], watch: null, tests: null };
    expect(states(facts)).toMatchObject({ code: 'na', deploy: 'na', canary: 'na', tests: 'na', work_log: 'ok', ai_check: 'ok' });
    expect(buildEvidence(facts).complete).toBe(true);
  });

  it('marks what a code change still lacks', () => {
    const facts = { ...FACTS, text: 'Đã sửa.', deploys: [], watch: null, tests: null, work: { count: 0, hours: 0 } };
    expect(states(facts)).toEqual({ code: 'missing', deploy: 'missing', canary: 'missing', tests: 'missing', work_log: 'missing', ai_check: 'ok' });
    expect(buildEvidence(facts).complete).toBe(false);
  });

  it('counts a commit of the deploy as the code even when the text names none', () => {
    expect(states({ ...FACTS, text: 'Đã sửa.' }).code).toBe('ok');
  });

  it('waits on a watch still running and fails on a regression', () => {
    expect(states({ ...FACTS, watch: { state: 'watching', deploy_ref: SHA } }).canary).toBe('pending');
    expect(states({ ...FACTS, watch: null }).canary).toBe('pending');
    expect(states({ ...FACTS, watch: { state: 'regressed', deploy_ref: SHA } }).canary).toBe('failed');
    expect(states({ ...FACTS, watch: { state: 'rolled_back', deploy_ref: SHA } }).canary).toBe('failed');
    expect(states({ ...FACTS, watch: { state: 'expired', deploy_ref: SHA } }).canary).toBe('missing');
    expect(buildEvidence({ ...FACTS, watch: { state: 'watching', deploy_ref: SHA } }).complete).toBe(false);
  });

  it('fails on failing tests and an AI check that is not met', () => {
    expect(states({ ...FACTS, tests: { command: 'pnpm test', passed: 10, failed: 2 } }).tests).toBe('failed');
    expect(states({ ...FACTS, tests: { command: 'pnpm test', passed: 0, failed: 0 } }).tests).toBe('missing');
    expect(states({ ...FACTS, ai: 'none' }).ai_check).toBe('pending');
    expect(states({ ...FACTS, ai: 'fail' }).ai_check).toBe('failed');
    expect(states({ ...FACTS, ai: 'missing_evidence' }).ai_check).toBe('failed');
    expect(states({ ...FACTS, ai: 'failed' }).ai_check).toBe('missing');
  });
});

/** A delivered owner-direct feature whose solution names the PR and the commit. */
async function delivered(env: Env): Promise<{ id: number; at: number }> {
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, FEATURE, { ownerDirect: true });
  await act(agent, made.id, 'start');
  const request = await act(agent, made.id, 'deliver', { solution: `Thêm phiếu món, gộp ${PR}.`, result: `Commit ${SHA} đã chạy.` });
  return { id: made.id, at: Date.parse(request.delivered_at!) };
}

/** Everything the evidence needs: a deploy linked to the request, a healthy watch, a test report, a work log, an AI pass. */
function proveAll(env: Env, id: number, parts: { deploy?: boolean; watch?: string } = {}): void {
  const at = new Date().toISOString();
  if (parts.deploy !== false) {
    raw(env).prepare(`INSERT INTO evidence_bundles (id, kind, project_id, commit_sha, digest, key_id, r2_key, created_by, created_at)
      VALUES (?, 'deploy', 'pad-order', ?, 'd', 'k', 'r', 'agent', ?)`).run(`b-${id}`, SHA, at);
    raw(env).prepare('INSERT INTO evidence_links (bundle_id, request_id) VALUES (?, ?)').run(`b-${id}`, id);
    raw(env).prepare(`INSERT INTO post_release_watch (request_id, project_id, deploy_ref, state, window_minutes, release_at, started_at, expires_at)
      VALUES (?, 'pad-order', ?, ?, 30, ?, ?, ?)`).run(id, SHA, parts.watch ?? 'healthy', at, at, at);
  }
  raw(env).prepare('UPDATE requests SET test_report = ? WHERE id = ?').run(JSON.stringify({ command: 'pnpm test', passed: 8, failed: 0 }), id);
  raw(env).prepare(`INSERT INTO work_logs (request_id, project_id, month, kind, description, hours, amount_vnd, created_by, created_at)
    VALUES (?, 'pad-order', '2026-11', 'labor', 'Làm phiếu món', 2, 0, 'agent', ?)`).run(id, at);
  const verdict = JSON.stringify({
    criteria: [{ criterion: 'Order 3 món', status: 'met', evidence: 'x', needed: '', provider: 'team', clear: true }], summary: 's',
  });
  raw(env).prepare(`INSERT INTO accept_checks (request_id, delivered_at, state, verdict_json, created_at)
    SELECT id, delivered_at, 'pass', ?, ? FROM requests WHERE id = ?`).run(verdict, at, id);
}

const kinds = async (env: Env, id: number) => (await getRequest(ctxOf(env, OWNER), id)).events.map((e) => e.kind);

describe('collecting the evidence of a delivery', () => {
  it('attaches a complete snapshot once and logs it only when it changes', async () => {
    const env = testEnv();
    const { id, at } = await delivered(env);
    proveAll(env, id);
    const first = await collectEvidence(env, id, at + HOUR);
    expect(first?.complete).toBe(true);
    await collectEvidence(env, id, at + 2 * HOUR);
    expect((await kinds(env, id)).filter((k) => k === AUTO_EVIDENCE_EVENT)).toHaveLength(1);
    const seen = await getRequest(ctxOf(env, PARTNER), id);
    expect(seen.auto_evidence?.complete).toBe(true);
    expect(seen.auto_evidence?.items.map((i) => i.key)).toEqual(['code', 'deploy', 'canary', 'tests', 'work_log', 'ai_check']);
    raw(env).prepare("UPDATE post_release_watch SET state = 'regressed' WHERE request_id = ?").run(id);
    expect((await collectEvidence(env, id, at + 3 * HOUR))?.complete).toBe(false);
    expect((await kinds(env, id)).filter((k) => k === AUTO_EVIDENCE_EVENT)).toHaveLength(2);
  });

  it('is nothing for a request that was never delivered', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, AGENT), FEATURE, { ownerDirect: true });
    expect(await collectEvidence(env, made.id, Date.now())).toBeNull();
    expect((await getRequest(ctxOf(env, OWNER), made.id)).auto_evidence).toBeNull();
  });
});

describe('acceptance on complete evidence', () => {
  it('accepts at the next round, without the silent wait, and says why', async () => {
    const env = testEnv();
    const { id, at } = await delivered(env);
    proveAll(env, id);
    expect(await runAutoAccept(env, at + HOUR)).toMatchObject({ accepted: 1, evidence_accepted: 1, noticed: 0 });
    const done = await getRequest(ctxOf(env, PARTNER), id);
    expect(done.status).toBe('accepted');
    expect(done.events.map((e) => e.kind)).toContain(EVIDENCE_ACCEPT_EVENT);
    expect(done.comments.at(-1)?.body).toMatch(/^Tự nghiệm thu theo bằng chứng/);
  });

  it('waits as before while any evidence is missing or pending', async () => {
    const env = testEnv();
    const { id, at } = await delivered(env);
    proveAll(env, id, { watch: 'watching' });
    expect(await runAutoAccept(env, at + HOUR)).toMatchObject({ accepted: 0, evidence_accepted: 0 });
    const waiting = await getRequest(ctxOf(env, OWNER), id);
    expect(waiting.status).toBe('delivered');
    expect(waiting.auto_evidence?.items.find((i) => i.key === 'canary')?.state).toBe('pending');
  });

  it('leaves the request to people once the requester has replied after the delivery', async () => {
    const env = testEnv();
    const { id, at } = await delivered(env);
    proveAll(env, id);
    await addComment(ctxOf(env, PARTNER), id, { body: 'Chiều nay mình thử ở bếp rồi báo.' });
    expect(await runAutoAccept(env, at + HOUR)).toMatchObject({ accepted: 0, evidence_accepted: 0 });
  });

  it('can be switched off with auto_accept_evidence', async () => {
    const env = testEnv();
    const { id, at } = await delivered(env);
    proveAll(env, id);
    await setSetting(env, 'auto_accept_evidence', 'off', new Date().toISOString());
    expect(await runAutoAccept(env, at + HOUR)).toMatchObject({ accepted: 0, evidence_accepted: 0 });
    expect((await getRequest(ctxOf(env, OWNER), id)).auto_evidence?.complete).toBe(true);
  });

  it('never skips a partner_check that still waits for a person', async () => {
    const env = testEnv();
    const { id, at } = await delivered(env);
    proveAll(env, id);
    raw(env).prepare("UPDATE requests SET partner_check = 'Bếp in thử 1 order 3 món tại cửa hàng.' WHERE id = ?").run(id);
    await setSetting(env, 'partner_check_gate', 'refuse', new Date().toISOString());
    expect(await runAutoAccept(env, at + HOUR)).toMatchObject({ accepted: 0, blocked: 1 });
  });
});

describe('the deploy of a delivery without a linked release (RT-1598)', () => {
  it('reads the running version a delivery reports from /health/version', () => {
    expect(healthVersion('Kiểm https://harbor.example/health/version trả 1.5.12+89d45ff')).toBe('1.5.12+89d45ff');
    expect(healthVersion('Bản 89d45ff2 đang chạy (theo /health/version).')).toBe('89d45ff2');
    expect(healthVersion('Đã kiểm /health/version: ok')).toBeNull();
    expect(healthVersion('Gộp commit 89d45ff')).toBeNull();
    expect(healthVersion('/health/version trả 20261129')).toBeNull();
  });

  it('counts the /health/version SHA in the delivery as the deploy when no release reached RT', () => {
    const facts = { ...FACTS, text: 'Gộp PR.\nXác minh: /health/version trả 1.5.12+89d45ff', deploys: [], watch: null };
    const built = buildEvidence(facts);
    expect(states(facts)).toEqual({ code: 'ok', deploy: 'ok', canary: 'na', tests: 'ok', work_log: 'ok', ai_check: 'ok' });
    expect(built.items.find((i) => i.key === 'deploy')?.detail).toContain('1.5.12+89d45ff');
    expect(built.complete).toBe(true);
    expect(states({ ...facts, text: 'Gộp PR, đã deploy.' })).toMatchObject({ deploy: 'missing', canary: 'missing' });
  });

  it('links a release of the project whose commit the delivery names, with that release\'s watch', async () => {
    const env = testEnv();
    const other = await delivered(env);
    const { id } = await delivered(env);
    const at = new Date().toISOString();
    const insert = raw(env).prepare(`INSERT INTO evidence_bundles (id, kind, project_id, commit_sha, digest, key_id, r2_key, created_by, created_at)
      VALUES (?, 'deploy', ?, ?, 'd', 'k', 'r', 'agent', ?)`);
    insert.run('b-elsewhere', 'other-project', `${SHA}0000`, at);
    insert.run('b-merge', 'pad-order', `${SHA}7890abcdef`, at);
    raw(env).prepare('INSERT INTO evidence_links (bundle_id, request_id) VALUES (?, ?)').run('b-merge', other.id);
    raw(env).prepare(`INSERT INTO post_release_watch (request_id, project_id, deploy_ref, state, window_minutes, release_at, started_at, expires_at)
      VALUES (?, 'pad-order', ?, 'healthy', 30, ?, ?, ?)`).run(other.id, `${SHA}7890abcdef`, at, at, at);
    const loaded = await loadFacts(env, id);
    expect(loaded?.facts.deploys).toEqual([{ commit_sha: `${SHA}7890abcdef`, created_at: at }]);
    expect(loaded?.facts.watch).toEqual({ state: 'healthy', deploy_ref: `${SHA}7890abcdef` });
    expect(states(loaded!.facts)).toMatchObject({ deploy: 'ok', canary: 'ok' });
  });

  it('never links a release whose commit the delivery does not name', async () => {
    const env = testEnv();
    const { id } = await delivered(env);
    raw(env).prepare(`INSERT INTO evidence_bundles (id, kind, project_id, commit_sha, digest, key_id, r2_key, created_by, created_at)
      VALUES ('b-x', 'deploy', 'pad-order', 'ffff0000aaaa1111', 'd', 'k', 'r', 'agent', ?)`).run(new Date().toISOString());
    expect((await loadFacts(env, id))?.facts.deploys).toEqual([]);
  });
});
