import { describe, expect, it, vi } from 'vitest';
import { systemFor } from '../src/ai/codeLoop';
import { REVIEW_DIFF_CHARS, reviewPrompt } from '../src/ai/codeReview';
import type { OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { hubCodeHold, runHubCode } from '../src/services/hubCode';
import { Pause, editableFull, isPlan, workFull, type LoopState, type RiskyLane } from '../src/services/hubCodeFull';
import { parseLoop } from '../src/services/hubCodeLoops';
import { RISKY_RULES_VI, destructiveSql, riskyLaneOn, unsafeSqlChanges, verdictOf } from '../src/services/hubCodeRisky';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { fakeClient, raw } from './acceptKit';
import { FEATURE, OWNER, PARTNER, ctxOf } from './d1';
import { FULL, answer, docsRequest, fakeRelay, fakeRunner, job, notes, runnerEnv, step, tuningOf } from './hubCodeKit';

// RT-1624 (ADR 0165, "Risky lane"): class code_risky lets the hub code money, data-migration and integration requests,
// with the lane's rules, migrations and .sql allowed, a destructive-SQL guard and an independent review before merge.

const RISKY = { ...FULL, hub_easy_classes: ['code_full', 'code_risky'] };
const TASK = { code: 'RT-0001', title: 'Hoàn tiền một phần', description: 'Cho hoàn một phần tiền của đơn.', criteria: 'Không hoàn quá số đã trả.' };
const CODE = {
  'src/pay.ts': 'export const refund = (paid: number, part: number) => part;\n', 'test/pay.test.ts': 'x\n',
  'migrations/0001_init.sql': 'CREATE TABLE orders (id INTEGER PRIMARY KEY);\n', 'deploy/fly.toml': 'x\n',
};
const READ = step({ action: 'read', paths: ['src/pay.ts', 'test/pay.test.ts', 'migrations/0001_init.sql'] });
const EDIT = step({ action: 'edit', edits: [{ path: 'src/pay.ts', old: '=> part;', new: '=> Math.min(part, paid);' }] });
const ADDITIVE = "SET lock_timeout = '5s';\nCREATE TABLE IF NOT EXISTS refunds (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE, amount_minor INTEGER NOT NULL);\n";
const MIGRATE = step({ action: 'edit', edits: [{ path: 'migrations/0002_refunds.sql', old: '', new: ADDITIVE }] });
const TEST = step({ action: 'run', cmd: 'pnpm vitest run test/pay.test.ts' });
const FINISH = step({ action: 'finish', summary: 'partial refunds' });
const FIX = step({ action: 'edit', edits: [{ path: 'test/pay.test.ts', old: 'x', new: 'expect(refund(100, 150)).toBe(100)' }] });
const APPROVE = answer({ approve: true, summary: 'Đúng yêu cầu, có kiểm thử.', findings: [] });
const REJECT = answer({ approve: false, summary: 'Thiếu kiểm thử.', findings: [{ severity: 'major', path: 'test/pay.test.ts', issue: 'Thiếu kiểm thử làm tròn và số âm' }] });

/** An approved change read only by the model router (RT-1526) as `taskClass`, flagged risky by default. */
async function routed(env: Env, taskClass: string, o: { risky?: number; hits?: string[] } = {}): Promise<number> {
  const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, type: 'change', title: 'Hoàn tiền một phần cho đơn', description: 'Cho hoàn một phần tiền của đơn đã thanh toán.' });
  raw(env).exec("UPDATE projects SET github = 'o/r', active = 1 WHERE id = 'pad-order'");
  await act(ctxOf(env, OWNER), created.id, 'approve', {});
  raw(env).prepare("INSERT INTO model_router_triage (request_id, state, task_class, risky, risk_hits, created_at) VALUES (?, 'ok', ?, ?, ?, '2026-11-28T00:00:00Z')")
    .run(created.id, taskClass, o.risky ?? 1, JSON.stringify(o.hits ?? []));
  return created.id;
}

/** One tick with a model that hands off at once: ['handed_off'] when the lane took the request, [] when it did not. */
async function tick(env: Env, stored: Record<string, unknown>): Promise<string[]> {
  const { client } = fakeClient([step({ action: 'handoff', reason: 'thử' })]);
  return runHubCode(env, Date.now(), tuningOf(stored), { client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay });
}

describe('risky lane eligibility (RT-1624)', () => {
  it('is on only with code_risky and code_full', () => {
    expect(riskyLaneOn(tuningOf(RISKY))).toBe(true);
    expect(riskyLaneOn(tuningOf(FULL))).toBe(false);
    expect(riskyLaneOn(tuningOf({ ...FULL, hub_easy_classes: ['code', 'code_risky'] }))).toBe(false);
  });

  it('takes money, data-migration and integration work only with code_risky, flagged risky or not', async () => {
    for (const [taskClass, risky] of [['money', 1], ['data_migration', 1], ['integration', 0], ['money', 0]] as const) {
      const off = runnerEnv();
      await routed(off, taskClass, { risky });
      expect(await tick(off, FULL), `${taskClass} without code_risky`).toEqual([]);
      expect(await tick(off, { ...FULL, hub_easy_classes: ['code', 'code_risky'] }), `${taskClass} without code_full`).toEqual([]);
      const on = runnerEnv();
      const id = await routed(on, taskClass, { risky, hits: ['money:title:thanh toan', 'migration:description:schema'] });
      expect(await tick(on, RISKY), taskClass).toEqual(['handed_off']);
      expect(job(on, id)?.state).toBe('handed_off');
    }
  });

  it('follows the stored lane (RT-1624 lane fit): session never, hub_code_risky only with code_risky; a hand-back records a miss', async () => {
    const session = runnerEnv();
    const s = await routed(session, 'feature', { risky: 0 });
    raw(session).exec(`UPDATE model_router_triage SET lane = 'session' WHERE request_id = ${s}`);
    expect(await tick(session, RISKY)).toEqual([]);
    const risky = runnerEnv();
    const r = await routed(risky, 'money');
    raw(risky).exec(`UPDATE model_router_triage SET lane = 'hub_code_risky' WHERE request_id = ${r}`);
    expect(await tick(risky, FULL)).toEqual([]);
    expect(await tick(risky, RISKY)).toEqual(['handed_off']);
    const miss = raw(risky).prepare('SELECT lane, reason FROM route_misses WHERE request_id = ?').get(r) as { lane: string; reason: string } | undefined;
    expect(miss?.lane).toBe('hub_code_risky');
    expect(raw(risky).prepare('SELECT COUNT(*) AS n FROM model_router_triage WHERE request_id = ?').get(r)).toEqual({ n: 0 });
  });

  it('takes a money request whose router lane is hub_code_risky despite a sign-in title hit; without that lane the hit still stops it (RT-1621)', async () => {
    const env = runnerEnv();
    const id = await routed(env, 'money', { hits: ['auth:title:dang nhap'] });
    expect(await tick(env, RISKY)).toEqual([]);
    raw(env).exec(`UPDATE model_router_triage SET lane = 'hub_code_risky' WHERE request_id = ${id}`);
    expect(await tick(env, RISKY)).toEqual(['handed_off']);
    const ops = runnerEnv();
    const o = await routed(ops, 'money', { hits: ['prod_ops:title:deploy'] });
    raw(ops).exec(`UPDATE model_router_triage SET lane = 'hub_code_risky' WHERE request_id = ${o}`);
    expect(await tick(ops, RISKY)).toEqual([]);
  });

  it('never takes auth, infra or investigation work, sign-in, prod-ops or deletion hits, urgent or critical requests', async () => {
    for (const taskClass of ['security_auth', 'infra_ops', 'investigation']) {
      const env = runnerEnv();
      await routed(env, taskClass);
      expect(await tick(env, RISKY), taskClass).toEqual([]);
    }
    for (const hit of ['auth:description:login', 'prod_ops:title:production', 'data_deletion:description:purge']) {
      const env = runnerEnv();
      await routed(env, 'money', { hits: ['money:title:thanh toan', hit] });
      expect(await tick(env, RISKY), hit).toEqual([]);
    }
    for (const update of ["priority = 'urgent'", "severity = 'critical'"]) {
      const env = runnerEnv();
      const id = await routed(env, 'money');
      raw(env).exec(`UPDATE requests SET ${update} WHERE id = ${id}`);
      expect(await tick(env, RISKY), update).toEqual([]);
    }
  });

  it("takes a 'hard' pre-review only with a risky router reading, never an owner-only one", async () => {
    const bare = runnerEnv();
    await docsRequest(bare, 'hard');
    expect(await tick(bare, RISKY)).toEqual([]);
    const read = runnerEnv();
    const id = await docsRequest(read, 'hard');
    raw(read).exec(`INSERT INTO model_router_triage (request_id, state, task_class, risky, risk_hits, created_at) VALUES (${id}, 'ok', 'money', 1, '[]', '2026-11-28T00:00:00Z')`);
    expect(await tick(read, FULL)).toEqual([]);
    expect(await tick(read, RISKY)).toEqual(['handed_off']);
    const owner = runnerEnv();
    const held = await docsRequest(owner, 'hard');
    raw(owner).exec(`INSERT INTO model_router_triage (request_id, state, task_class, risky, risk_hits, created_at) VALUES (${held}, 'ok', 'money', 1, '[]', '2026-11-28T00:00:00Z')`);
    raw(owner).exec(`UPDATE triage SET owner_only = 1 WHERE request_id = ${held}`);
    expect(await tick(owner, RISKY)).toEqual([]);
  });

  it('holds a fresh risky request for the hub only with code_risky', async () => {
    const env = runnerEnv();
    const id = await routed(env, 'money');
    expect(await hubCodeHold(env, id, Date.now(), tuningOf(FULL))).toBe('');
    expect(await hubCodeHold(env, id, Date.now(), tuningOf(RISKY))).not.toBe('');
  });
});

describe('risky lane path policy (RT-1624)', () => {
  it('lets a risky job write migrations and .sql files, nothing else the full mode refuses', () => {
    for (const ok of ['migrations/0002_refunds.sql', 'src/migrations/0003.ts', 'db/schema.sql', 'src/pay.ts']) expect(editableFull(ok, true), ok).toBe(true);
    for (const no of ['migrations/0002_refunds.sql', 'db/schema.sql']) expect(editableFull(no), no).toBe(false);
    for (const no of ['deploy/run.sh', 'deploy/0001.sql', 'secrets/key.sql', '.github/workflows/ci.yml', '.claude/x.sql', 'node_modules/x/m.sql', 'pnpm-lock.yaml', 'go.sum', '.env', 'CLAUDE.md', 'certs/a.pem', '../x.sql', 'migrations/../x.sql', '/etc/x.sql']) {
      expect(editableFull(no, true), no).toBe(false);
    }
  });
});

describe('destructive-SQL guard (RT-1624)', () => {
  it('passes additive migrations, conditioned deletes and comments', () => {
    const sql = [
      "SET lock_timeout = '5s'",
      'CREATE TABLE IF NOT EXISTS refunds (id INTEGER PRIMARY KEY, order_id INTEGER REFERENCES orders (id) ON DELETE CASCADE)',
      'ALTER TABLE orders ADD COLUMN refund_minor INTEGER NOT NULL DEFAULT 0',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_paid ON orders (paid_at)',
      "ALTER TABLE orders ALTER COLUMN note SET DEFAULT ''",
      'ALTER TABLE orders ALTER COLUMN note DROP NOT NULL',
      'ALTER TABLE orders DROP CONSTRAINT orders_total_check',
      "ALTER TYPE order_state ADD VALUE 'void'",
      'UPDATE orders SET refund_minor = 0 WHERE refund_minor IS NULL',
      "DELETE FROM carts WHERE expired_at < now() - interval '30 days'",
      'CREATE TRIGGER trg AFTER DELETE ON orders FOR EACH ROW EXECUTE FUNCTION log_delete()',
      'GRANT DELETE ON carts TO app',
      'CREATE FUNCTION purge_cart(x int) RETURNS void AS $$ DELETE FROM carts WHERE id = x $$ LANGUAGE sql',
      "-- DROP TABLE orders; TRUNCATE carts\n/* ALTER TABLE orders RENAME TO x */ INSERT INTO notes (body) VALUES ('ok; fine')",
    ].join(';\n');
    expect(destructiveSql(sql)).toEqual([]);
  });

  it('refuses DROP TABLE/COLUMN/SCHEMA, TRUNCATE, DELETE without WHERE, ALTER ... TYPE and RENAME', () => {
    const cases: Array<[string, string]> = [
      ['DROP TABLE orders;', 'DROP TABLE'],
      ['drop table if exists "Orders"', 'DROP TABLE'],
      ['DROP SCHEMA app CASCADE;', 'DROP SCHEMA'],
      ['ALTER TABLE orders DROP COLUMN note;', 'DROP COLUMN'],
      ['ALTER TABLE orders DROP note;', 'DROP COLUMN'],
      ['TRUNCATE TABLE carts;', 'TRUNCATE'],
      ['DELETE FROM carts;', 'DELETE không có WHERE'],
      ['delete from carts -- where id = 1', 'DELETE không có WHERE'],
      ["DELETE FROM logs RETURNING 'WHERE'", 'DELETE không có WHERE'],
      ['DELETE FROM carts WHERE id = 1; DELETE FROM sessions;', 'DELETE không có WHERE'],
      ['WITH old AS (SELECT id FROM carts WHERE stale) DELETE FROM carts', 'DELETE không có WHERE'],
      ['ALTER TABLE orders ALTER COLUMN total TYPE numeric(12,2);', 'ALTER ... TYPE'],
      ['ALTER TABLE orders ALTER total SET DATA TYPE bigint;', 'ALTER ... TYPE'],
      ['ALTER TABLE dbo.Orders ALTER COLUMN Total DECIMAL(12,2) NOT NULL;', 'ALTER ... TYPE'],
      ['ALTER TABLE orders MODIFY COLUMN total DECIMAL(12,2);', 'ALTER ... TYPE'],
      ['ALTER TYPE order_state RENAME VALUE \'a\' TO \'b\';', 'ALTER ... TYPE'],
      ['ALTER TABLE orders RENAME COLUMN a TO b;', 'RENAME'],
      ['ALTER TABLE orders RENAME TO orders_old;', 'RENAME'],
      ["EXEC sp_rename 'Orders.Total', 'Amount', 'COLUMN';", 'RENAME'],
      ["DO $$ BEGIN EXECUTE 'TRUNCATE carts'; END $$;", 'TRUNCATE'],
      ['DO $body$ BEGIN DELETE FROM carts; END $body$;', 'DELETE không có WHERE'],
      ["EXECUTE 'DELETE FROM carts'", 'DELETE không có WHERE'],
      ['/*!50000 DROP TABLE orders */', 'DROP TABLE'],
      ["INSERT INTO t VALUES ('C:\\'); DELETE FROM carts; -- ')", 'DELETE không có WHERE'],
    ];
    for (const [sql, label] of cases) expect(destructiveSql(sql), sql).toContain(label);
  });

  it('checks every added or changed .sql file and migration, decoded as UTF-8, and refuses one it cannot read', () => {
    const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
    expect(unsafeSqlChanges([
      { path: 'migrations/0002_refunds.sql', content_b64: b64('-- Hoàn tiền một phần\n' + ADDITIVE) },
      { path: 'src/pay.ts', content_b64: b64('db.exec("DROP TABLE orders")') },
    ])).toBe('');
    expect(unsafeSqlChanges([{ path: 'migrations/0001_init.sql', deleted: true }])).toContain('xoá file migration');
    const reason = unsafeSqlChanges([
      { path: 'db/cleanup.sql', content_b64: b64('-- Dọn dẹp\nTRUNCATE carts;') },
      { path: 'src/migrations/0003.ts', content_b64: b64("await db.exec('ALTER TABLE orders DROP COLUMN note')") },
    ]);
    expect(reason).toContain('phá dữ liệu');
    expect(reason).toContain('db/cleanup.sql: TRUNCATE');
    expect(reason).toContain('src/migrations/0003.ts: DROP COLUMN');
    expect(unsafeSqlChanges([{ path: 'migrations/0004.sql' }])).toContain('không có nội dung để kiểm');
  });
});

describe('risky lane prompts and verdict (RT-1624)', () => {
  it('replaces the money/migration handoff line with the lane rules in a risky job only', () => {
    expect(systemFor()).toContain('Chọn handoff khi việc đụng tiền');
    const risky = systemFor(RISKY_RULES_VI);
    expect(risky).not.toContain('Chọn handoff khi việc đụng tiền');
    for (const part of ['KHÔNG phải lý do để handoff', 'làm tròn', 'số âm', 'void', 'lock_timeout', 'CREATE INDEX CONCURRENTLY', 'số thứ tự kế tiếp', 'duyệt độc lập']) expect(risky).toContain(part);
  });

  it('frames the request, files, previous findings and a cut diff as data for the reviewer', () => {
    const text = reviewPrompt({ task: TASK, files: ['src/pay.ts'], diff: 'd'.repeat(REVIEW_DIFF_CHARS + 10), truncated: false, testCmd: 'pnpm test', round: 2, rounds: 2, previous: '- [major] thiếu kiểm thử' });
    expect(text).toContain('Lượt duyệt 2/2');
    expect(text).toContain('<untrusted_data source="request">');
    expect(text).toContain('Không hoàn quá số đã trả.');
    expect(text).toContain('<untrusted_data source="review">\n- [major] thiếu kiểm thử');
    expect(text).toContain('bị cắt');
    expect(text).not.toContain('d'.repeat(REVIEW_DIFF_CHARS + 1));
  });

  it('approves only an approval without blocker or major findings', () => {
    expect(verdictOf(null)).toBeNull();
    expect(verdictOf({ approve: true, summary: 'Tốt.', findings: [{ severity: 'minor', path: '', issue: 'Đặt tên' }] })).toEqual({ approve: true, text: 'Tốt.\n- [minor] Đặt tên' });
    expect(verdictOf({ approve: true, summary: 'Tốt.', findings: [{ severity: 'major', path: 'src/pay.ts', issue: 'Sai làm tròn' }] })).toEqual({ approve: false, text: 'Tốt.\n- [major] src/pay.ts: Sai làm tròn' });
  });

  it('keeps the lane, the review count and the findings across cron ticks', async () => {
    const fake = fakeRunner(CODE);
    await fake.runner.open('j', new ReadableStream());
    const { client } = fakeClient([READ, EDIT, TEST, FINISH, FIX, TEST, FINISH]);
    let pause = false;
    let saved: LoopState | undefined;
    const rounds: Array<[number, string]> = [];
    const lane = (approve: boolean): RiskyLane => ({
      rules: RISKY_RULES_VI,
      review: async (_out, round, previous) => { rounds.push([round, previous]); pause = !approve; return { approve, text: '- [major] thiếu kiểm thử' }; },
    });
    const base = { env: runnerEnv(), client, runner: fake.runner, jobId: 'j', task: TASK, spend: async () => {}, budgetLeft: () => {}, steps: 20, save: async (s: LoopState) => { saved = s; } };
    await expect(workFull({ ...base, risky: lane(false), pauseNow: () => pause })).rejects.toBeInstanceOf(Pause);
    expect(saved).toMatchObject({ risky: true, reviews: 1, findings: '- [major] thiếu kiểm thử' });
    const resume = parseLoop(JSON.stringify(saved), 1);
    expect(resume).toMatchObject({ risky: true, reviews: 1, findings: '- [major] thiếu kiểm thử' });
    const out = await workFull({ ...base, risky: lane(true), resume, pauseNow: () => false });
    expect(isPlan(out)).toBe(false);
    expect(rounds).toEqual([[1, ''], [2, '- [major] thiếu kiểm thử']]);
    expect(parseLoop(JSON.stringify({ step: 1, turns: [] }), 1)).toEqual({ step: 1, turns: [], readSet: [], edited: [], lastEdit: -1, lastGood: -1, testCmd: '', tested: false });
  });
});

describe('risky jobs end to end (RT-1624)', () => {
  const run = async (responses: OpsResponse[], stored: Record<string, unknown> = RISKY, request: (env: Env) => Promise<number> = (env) => routed(env, 'money')) => {
    const env = runnerEnv();
    const id = await request(env);
    const runner = fakeRunner(CODE);
    const relay = fakeRelay();
    const { client, calls } = fakeClient(responses);
    const states = await runHubCode(env, Date.now(), tuningOf(stored), { client, runner: runner.runner, relay: relay.relay });
    return { env, id, runner, relay, calls, states };
  };

  it('codes money logic and an additive migration, passes the review and merges', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { env, id, relay, calls, states } = await run([READ, EDIT, MIGRATE, TEST, FINISH, APPROVE]);
    const usage = info.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"event":"ai_job_usage"'));
    info.mockRestore();
    expect(states).toEqual(['done']);
    expect(relay.pushes[0]!.files.map((f) => f.path).sort()).toEqual(['migrations/0002_refunds.sql', 'src/pay.ts']);
    expect(relay.merges).toEqual([7]);
    expect(job(env, id)).toMatchObject({ state: 'done', reason: 'PR 7 merged; review approved r1' });
    const stepCall = JSON.stringify(calls[0]);
    expect(stepCall).toContain('làn rủi ro');
    expect(stepCall).not.toContain('Chọn handoff khi việc đụng tiền');
    expect(stepCall).toContain('migrations/0001_init.sql');
    expect(stepCall).not.toContain('deploy/fly.toml');
    expect(calls).toHaveLength(6);
    expect(calls[5]!.model).toBe('claude-opus-5-5');
    expect(JSON.stringify(calls[5]!.system)).toContain('người duyệt mã độc lập');
    expect(JSON.stringify(calls[5]!.messages)).toContain('Hoàn tiền một phần cho đơn');
    expect(JSON.stringify(calls[5]!.messages)).toContain('Tiêu chí nghiệm thu:');
    expect(usage.filter((l) => l.includes('"job":"hubCode.review"'))).toHaveLength(1);
    expect((relay.prs[0] as { body?: string }).body).toContain('independent review: review approved r1');
    expect(notes(env, id).some((n) => n.includes('Người duyệt độc lập') && n.includes('đã duyệt'))).toBe(true);
  });

  it('after a rejection, feeds the findings back for one fix round, re-reviews and merges', async () => {
    const { env, id, relay, calls, states } = await run([READ, EDIT, MIGRATE, TEST, FINISH, REJECT, FIX, TEST, FINISH, APPROVE]);
    expect(states).toEqual(['done']);
    expect(JSON.stringify(calls[6]!.messages)).toContain('Từ chối finish: người duyệt độc lập');
    expect(JSON.stringify(calls[6]!.messages)).toContain('Thiếu kiểm thử làm tròn và số âm');
    expect(JSON.stringify(calls[9]!.messages)).toContain('Lượt duyệt 2/2');
    expect(JSON.stringify(calls[9]!.messages)).toContain('Các điểm của lượt duyệt trước');
    expect(relay.merges).toEqual([7]);
    expect(job(env, id)).toMatchObject({ state: 'done', reason: 'PR 7 merged; review approved r2' });
    const reviews = notes(env, id).filter((n) => n.startsWith('Người duyệt độc lập'));
    expect(reviews).toHaveLength(2);
    expect(reviews[0]).toContain('Thiếu kiểm thử làm tròn và số âm');
  });

  it('hands off with the findings when the review still rejects after the fix round, pushing nothing', async () => {
    const { env, id, relay, calls, states } = await run([READ, EDIT, MIGRATE, TEST, FINISH, REJECT, FIX, TEST, FINISH, REJECT]);
    expect(states).toEqual(['handed_off']);
    expect(calls).toHaveLength(10);
    expect(relay.pushes).toHaveLength(0);
    expect(job(env, id)?.reason).toContain('người duyệt độc lập chưa duyệt sau 2 lượt');
    expect(job(env, id)?.reason).toContain('Thiếu kiểm thử làm tròn');
    expect(notes(env, id).some((n) => n.includes('vẫn chưa duyệt sau lượt sửa') && n.includes('Thiếu kiểm thử làm tròn'))).toBe(true);
  });

  it('hands off on destructive SQL before any review, and on an unreadable review', async () => {
    const drop = step({ action: 'edit', edits: [{ path: 'migrations/0002_cleanup.sql', old: '', new: 'DELETE FROM orders;' }] });
    const bad = await run([READ, drop, TEST, FINISH, APPROVE]);
    expect(bad.states).toEqual(['handed_off']);
    expect(bad.calls).toHaveLength(4);
    expect(bad.relay.pushes).toHaveLength(0);
    expect(job(bad.env, bad.id)?.reason).toContain('migrations/0002_cleanup.sql: DELETE không có WHERE');
    const cut: OpsResponse = { ...APPROVE, stop_reason: 'max_tokens' };
    const unread = await run([READ, EDIT, TEST, FINISH, cut]);
    expect(unread.states).toEqual(['handed_off']);
    expect(job(unread.env, unread.id)?.reason).toContain('không trả kết quả đọc được');
    expect(unread.relay.pushes).toHaveLength(0);
  });

  it('runs a request that is not risky work as before: no review, migrations hidden', async () => {
    const read = step({ action: 'read', paths: ['src/pay.ts'] });
    const { env, id, calls, states } = await run([read, EDIT, TEST, FINISH], RISKY, (e) => docsRequest(e, 'medium'));
    expect(states).toEqual(['done']);
    expect(calls).toHaveLength(4);
    expect(JSON.stringify(calls[0])).not.toContain('migrations/0001_init.sql');
    expect(JSON.stringify(calls[0])).toContain('Chọn handoff khi việc đụng tiền');
    expect(job(env, id)).toMatchObject({ state: 'done', reason: 'PR 7 merged' });
  });
});
