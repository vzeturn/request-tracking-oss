import { describe, expect, it } from 'vitest';
import { HUB_CODE_REPORT_KEY, hubCodeReport, reasonKey, reportText, runHubCodeReport } from '../src/services/hubCodeReport';
import { getSetting } from '../src/services/settings';
import { loopEnv, raw } from './acceptKit';
import { docsRequest } from './hubCodeKit';

// RT-1626: the daily report of the hub's code jobs: done (merged, open PR, multi-repo, plans), handed_off and failed by reason.

let requestId = 0;
const job = (env: ReturnType<typeof loopEnv>, n: number, state: string, reason: string, finished: string) =>
  raw(env).prepare("INSERT INTO hub_code_jobs (request_id, round_key, repo, state, reason, created_at, finished_at) VALUES (?, ?, 'o/r', ?, ?, ?, ?)")
    .run(requestId, `k${n}`, state, reason, finished, finished);

async function seeded() {
  const env = loopEnv();
  requestId = await docsRequest(env);
  // Vietnam day 2026-11-29 = 2026-11-28T17:00Z .. 2026-11-29T17:00Z.
  job(env, 1, 'done', 'PR 12 merged', '2026-11-28T18:00:00Z');
  job(env, 2, 'done', 'PR 13 merged; review approved r1', '2026-11-29T03:00:00Z');
  job(env, 3, 'done', 'PR 14', '2026-11-29T04:00:00Z');
  job(env, 4, 'done', 'PRs o/r#7, example-org/acme-pms#8 open (multi-repo, not merged)', '2026-11-29T05:00:00Z');
  job(env, 5, 'done', 'plan 3 slices', '2026-11-29T06:00:00Z');
  job(env, 6, 'handed_off', 'hết 40 lượt mà chưa xong', '2026-11-29T07:00:00Z');
  job(env, 7, 'handed_off', 'hết 60 lượt mà chưa xong', '2026-11-29T08:00:00Z');
  job(env, 8, 'failed', 'mở archive example-org/acme-pms không được sau 3 lần: kết nối bị ngắt', '2026-11-29T09:00:00Z');
  job(env, 9, 'failed', 'runner POST /jobs: 524 RUNNER', '2026-11-29T16:59:59Z');
  job(env, 10, 'failed', 'outside the day', '2026-11-29T17:00:00Z');
  job(env, 11, 'skipped', 'claimed by someone else', '2026-11-29T10:00:00Z');
  return env;
}

describe('hub code daily report (RT-1626)', () => {
  it('counts the Vietnam day: done by kind, handed_off and failed by folded reason', async () => {
    const r = await hubCodeReport((await seeded()), '2026-11-29');
    expect(r).toMatchObject({
      day: '2026-11-29', total: 10, skipped: 1,
      done: { total: 5, merged: 2, open_pr: 1, multi_repo: 1, plans: 1 },
      handed_off: { total: 2, reasons: [{ reason: 'hết # lượt mà chưa xong', count: 2 }] },
      failed: { total: 2 },
    });
    expect(r.failed.reasons.map((x) => x.reason)).toEqual(['mở archive example-org/acme-pms không được sau # lần: kết nối bị ngắt', 'runner POST /jobs: # RUNNER']);
    const text = reportText(r);
    expect(text).toContain('PR đã merge 2');
    expect(text).toContain('2 × hết # lượt mà chưa xong');
    expect(reasonKey('')).toBe('(không ghi lý do)');
  });

  it('runs once a Vietnam day after 08:00, stores the report and posts only a day with jobs', async () => {
    const env = (await seeded());
    const sent: string[] = [];
    const send = async (t: string) => { sent.push(t); };
    const early = Date.parse('2026-11-30T00:30:00Z'); // 07:30 in Vietnam
    expect(await runHubCodeReport(env, early, send)).toBe('not_due');
    const at = Date.parse('2026-11-30T01:30:00Z');
    expect(await runHubCodeReport(env, at, send)).toBe('sent');
    expect(await runHubCodeReport(env, at + 3_600_000, send)).toBe('not_due');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('ngày 2026-11-29');
    expect(JSON.parse(await getSetting(env, HUB_CODE_REPORT_KEY))).toMatchObject({ day: '2026-11-29', total: 10 });
    // 2026-11-30 holds the job finished at its first second; 2026-12-01 has none.
    expect(await runHubCodeReport(env, at + 86_400_000, send)).toBe('sent');
    expect(await runHubCodeReport(env, at + 2 * 86_400_000, send)).toBe('empty');
    expect(sent).toHaveLength(2);
  });

  it('keeps the day open when posting fails, so the next tick sends it', async () => {
    const env = (await seeded());
    const at = Date.parse('2026-11-30T01:30:00Z');
    await expect(runHubCodeReport(env, at, async () => { throw new Error('discord 500'); })).rejects.toThrow('discord 500');
    expect(await runHubCodeReport(env, at, null)).toBe('sent');
  });
});
