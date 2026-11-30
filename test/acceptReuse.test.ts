import { describe, expect, it } from 'vitest';
import { runAcceptCheck } from '../src/services/acceptCheck';
import { evidenceFingerprint } from '../src/services/acceptFingerprint';
import { getRequest } from '../src/services/requests';
import { addComment } from '../src/services/workflow';
import { OWNER, PARTNER, ctxOf } from './d1';
import { delivered, fakeClient, loopEnv, raw, redeliver, reply } from './acceptKit';

const MISSING = reply([{ status: 'needs_evidence', clear: true }]);
type Check = { id: number; reused_from: number | null; state: string; model: string; cost_usd: number; summary: string; evidence_hash: string };
const checks = (env: ReturnType<typeof loopEnv>, id: number): Check[] =>
  raw(env).prepare('SELECT * FROM accept_checks WHERE request_id = ? ORDER BY id').all(id) as Check[];

async function checkedOnce() {
  const env = loopEnv();
  const id = await delivered(env);
  const fake = fakeClient([MISSING]);
  await runAcceptCheck(env, Date.now(), fake.client);
  return { env, id, ...fake };
}

describe('acceptance check reuses a verdict on unchanged evidence (ADR 0068)', () => {
  it('keeps the earlier verdict without calling the AI after an identical redelivery', async () => {
    const { env, id, client, calls } = await checkedOnce();
    expect(calls).toHaveLength(1);
    await redeliver(env, id);
    const second = await runAcceptCheck(env, Date.now(), client);
    expect(second).toMatchObject({ request: id, state: 'missing_evidence', skipped: '' });
    expect(calls).toHaveLength(1);
    const [first, reused] = checks(env, id);
    expect(reused).toMatchObject({ reused_from: first!.id, model: '', cost_usd: 0, state: 'missing_evidence' });
    expect(reused!.summary.startsWith('Giữ kết luận cũ')).toBe(true);
    expect(reused!.evidence_hash).toBe(first!.evidence_hash);
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.comments.some((c) => c.body.includes('Giữ kết luận của lần kiểm tra trước') && c.body.includes(`#${first!.id}`))).toBe(true);
    // No second evidence file and no second AI usage row.
    expect(detail.attachments.filter((a) => a.filename.includes('ai-kiem-tra-nghiem-thu'))).toHaveLength(1);
    expect(raw(env).prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'accept'").get()).toEqual({ n: 1 });
  });

  it('calls the AI again when a comment, an attachment or the solution changed', async () => {
    const { env, id, client, calls } = await checkedOnce();
    await addComment(ctxOf(env, PARTNER), id, { body: 'Đã in thử, phiếu đúng.' });
    await redeliver(env, id);
    await runAcceptCheck(env, Date.now(), client);
    expect(calls).toHaveLength(2);

    raw(env).exec(`INSERT INTO attachments (id, request_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
      VALUES ('11111111-1111-1111-1111-111111111111', ${id}, 0, 'phieu.png', 'image/png', 10, 'k', 'agent:imac', '2026-11-21T00:00:00Z')`);
    await redeliver(env, id);
    await runAcceptCheck(env, Date.now(), client);
    expect(calls).toHaveLength(3);

    await redeliver(env, id, 'Giải pháp khác hẳn lần trước.');
    await runAcceptCheck(env, Date.now(), client);
    expect(calls).toHaveLength(4);
    expect(checks(env, id).every((c) => c.reused_from === null)).toBe(true);
  });

  it('ignores what the checker itself wrote', async () => {
    const { env, id } = await checkedOnce();
    const before = await evidenceFingerprint(env, (await rowOf(env, id)));
    raw(env).exec(`INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
      VALUES (${id}, 'Trợ lý AI (nghiệm thu)', 'owner', 'bảng khác', 0, 'web', 'comment', '2026-11-21T00:00:00Z')`);
    raw(env).exec(`INSERT INTO attachments (id, request_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
      VALUES ('22222222-2222-2222-2222-222222222222', ${id}, 0, 'ai.md', 'text/markdown', 5, 'k2', 'ai:acceptor', '2026-11-21T00:00:00Z')`);
    expect(await evidenceFingerprint(env, await rowOf(env, id))).toBe(before);
    raw(env).exec(`INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
      VALUES (${id}, 'An', 'partner', 'ý kiến', 0, 'web', 'comment', '2026-11-21T00:00:01Z')`);
    expect(await evidenceFingerprint(env, await rowOf(env, id))).not.toBe(before);
  });

  it('a person sharing the checker\'s name still counts, and a re-run test report only differs in its run time', async () => {
    const { env, id } = await checkedOnce();
    const report = (ranAt: string) => JSON.stringify({ command: 'pnpm test', passed: 5, failed: 0, ran_at: ranAt });
    raw(env).prepare('UPDATE requests SET test_report = ? WHERE id = ?').run(report('2026-11-21T01:00:00Z'), id);
    const before = await evidenceFingerprint(env, await rowOf(env, id));
    raw(env).prepare('UPDATE requests SET test_report = ? WHERE id = ?').run(report('2026-11-21T02:00:00Z'), id);
    expect(await evidenceFingerprint(env, await rowOf(env, id))).toBe(before);
    raw(env).exec(`INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
      VALUES (${id}, 'Trợ lý AI (nghiệm thu)', 'partner', 'tôi trùng tên', 0, 'web', 'comment', '2026-11-21T00:00:02Z')`);
    expect(await evidenceFingerprint(env, await rowOf(env, id))).not.toBe(before);
  });

  it('an owner re-run reuses unless forced, and a forced one calls the AI', async () => {
    const { env, id, client, calls } = await checkedOnce();
    await redeliver(env, id);
    expect(await runAcceptCheck(env, Date.now(), client, { requestId: id })).toMatchObject({ reused_from: checks(env, id)[0]!.id });
    expect(calls).toHaveLength(1);
    await redeliver(env, id); // the kept verdict sent the request back to the team
    await runAcceptCheck(env, Date.now(), client, { requestId: id, force: true });
    expect(calls).toHaveLength(2);
    expect(checks(env, id).map((c) => c.reused_from !== null)).toEqual([false, true, false]);
  });

  it('a dry run never reuses and writes no check row', async () => {
    const { env, id, client, calls } = await checkedOnce();
    await runAcceptCheck(env, Date.now(), client, { requestId: id, dry: true });
    expect(calls).toHaveLength(2);
    expect(checks(env, id)).toHaveLength(1);
  });
});

const rowOf = async (env: ReturnType<typeof loopEnv>, id: number) => raw(env).prepare('SELECT * FROM requests WHERE id = ?').get(id) as Record<string, unknown>;
