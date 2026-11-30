import { describe, expect, it } from 'vitest';
import { setDispatchTuning } from '../src/services/dispatchTuning';
import { nextLevel, projectRiskReport, refreshProjectRisk, riskCaps, riskDeliverGap } from '../src/services/projectRisk';
import { createRequest } from '../src/services/requests';
import { routeAndRecord, withRiskReviewer, type WorkRoute } from '../src/services/workRouting';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1046: the 14-day quality risk score of a project steers reviewer, live check before deliver and batch size. */

const NOW = Date.parse('2026-11-24T12:00:00Z');
const T = { risk_threshold_pct: 15, risk_clear_pct: 5, risk_min_deliveries: 3 };
const iso = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();

/** A request of `project` delivered `deliveredAgo` minutes before NOW; `reopenedAgo` adds a reopen after it. */
async function delivered(env: ReturnType<typeof testEnv>, project: string, deliveredAgo: number, reopenedAgo?: number): Promise<number> {
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `Yêu cầu ${project} ${deliveredAgo}` });
  await env.DB.prepare('UPDATE requests SET project_id = ? WHERE id = ?').bind(project, made.id).run();
  await act(ctxOf(env, OWNER), made.id, 'approve');
  await act(ctxOf(env, OWNER), made.id, 'start');
  await act(ctxOf(env, OWNER), made.id, 'deliver', { solution: 'Sửa xong bộ lọc.', result: 'Đã chạy đúng trên console.' } as never);
  await env.DB.prepare("UPDATE events SET created_at = ? WHERE request_id = ? AND kind = 'action:deliver'").bind(iso(deliveredAgo), made.id).run();
  if (reopenedAgo !== undefined) {
    await env.DB.prepare("INSERT INTO events (request_id, kind, actor, actor_kind, detail, created_at) VALUES (?, 'action:reopen', 'Chủ dự án', 'owner', '', ?)")
      .bind(made.id, iso(reopenedAgo)).run();
  }
  return made.id;
}

const levelOf = async (env: ReturnType<typeof testEnv>, project: string) =>
  (await refreshProjectRisk(env, NOW, project)).find((r) => r.project_id === project);

describe('nextLevel', () => {
  it('raises at the threshold, only with enough deliveries', () => {
    expect(nextLevel('normal', 10, 1, T).level).toBe('normal');
    expect(nextLevel('normal', 10, 2, T)).toMatchObject({ level: 'elevated', reason: expect.stringContaining('20%') });
    expect(nextLevel('normal', 2, 2, T).level).toBe('normal');
  });
  it('holds between the two thresholds and clears under the lower one with a reason', () => {
    expect(nextLevel('elevated', 10, 1, T)).toMatchObject({ level: 'elevated', reason: '' });
    expect(nextLevel('elevated', 100, 4, T).level).toBe('normal');
    expect(nextLevel('elevated', 1, 0, T).level).toBe('elevated'); // too few deliveries to clear
    expect(nextLevel('elevated', 100, 4, T).reason).toContain('dưới 5%');
    expect(nextLevel('elevated', 0, 0, T).level).toBe('normal');
  });
});

describe('project risk score', () => {
  it('counts reopened-after-deliver requests of the last 14 days only, per project', async () => {
    const env = testEnv();
    await delivered(env, 'pad-order', 60, 30);
    await delivered(env, 'pad-order', 120);
    await delivered(env, 'pad-order', 180);
    await delivered(env, 'pad-order', 20 * 24 * 60, 20 * 24 * 60 - 5); // outside the window
    const row = await levelOf(env, 'pad-order');
    expect(row).toMatchObject({ delivered: 3, troubled: 1, score_pct: 33.3, level: 'elevated' });
    expect((await levelOf(env, 'site-backup'))).toMatchObject({ delivered: 0, score_pct: null, level: 'normal' });
  });

  it('counts a failed review round as rework and a reopen before the delivery as none', async () => {
    const env = testEnv();
    const a = await delivered(env, 'pad-order', 60);
    await delivered(env, 'pad-order', 70);
    await delivered(env, 'pad-order', 80);
    await env.DB.prepare("INSERT INTO request_reviews (request_id, verdict, rounds, reviewer, findings, created_at) VALUES (?, 'fail', 1, 'opus', 'x', ?)").bind(a, iso(90)).run();
    expect(await levelOf(env, 'pad-order')).toMatchObject({ delivered: 3, troubled: 1 });
  });

  it('records the event with the reason on each change and lowers under 5%', async () => {
    const env = testEnv();
    const first = await delivered(env, 'pad-order', 60, 30);
    await delivered(env, 'pad-order', 70);
    await delivered(env, 'pad-order', 80);
    expect((await levelOf(env, 'pad-order'))?.level).toBe('elevated');
    expect((await levelOf(env, 'pad-order'))?.level).toBe('elevated'); // no second event
    await env.DB.prepare("DELETE FROM events WHERE request_id = ? AND kind = 'action:reopen'").bind(first).run();
    expect((await levelOf(env, 'pad-order'))?.level).toBe('normal');
    const { results } = await env.DB.prepare('SELECT from_level, to_level, reason FROM project_risk_events WHERE project_id = ? ORDER BY id').bind('pad-order').all();
    expect(results.map((e) => `${e.from_level}>${e.to_level}`)).toEqual(['normal>elevated', 'elevated>normal']);
    expect(String(results[0]!.reason)).toContain('33,3%');
    expect(String(results[1]!.reason)).toContain('trở về mức bình thường');
  });

  it('the threshold is a runtime setting', async () => {
    const env = testEnv();
    await delivered(env, 'pad-order', 60, 30);
    await delivered(env, 'pad-order', 70);
    await delivered(env, 'pad-order', 80);
    await delivered(env, 'pad-order', 90);
    expect((await levelOf(env, 'pad-order'))?.level).toBe('elevated'); // 25% >= 15%
    await setDispatchTuning(ctxOf(env, OWNER), { risk_threshold_pct: 40, risk_clear_pct: 30 });
    expect((await levelOf(env, 'pad-order'))?.level).toBe('normal'); // 25% < 30%
  });

  it('is readable as a report with thresholds, effects and recent changes', async () => {
    const env = testEnv();
    await delivered(env, 'pad-order', 60, 30);
    await delivered(env, 'pad-order', 70);
    await delivered(env, 'pad-order', 80);
    const report = await projectRiskReport(env, {}, NOW) as { threshold_pct: number; projects: Array<{ project_id: string; level: string }>; recent_changes: unknown[]; effects_when_elevated: object };
    expect(report.threshold_pct).toBe(15);
    expect(report.projects[0]).toMatchObject({ project_id: 'pad-order', level: 'elevated' });
    expect(report.recent_changes).toHaveLength(1);
    expect(report.effects_when_elevated).toMatchObject({ reviewer: 'opus', live_check_before_deliver: true, batch_size: 1 });
  });
});

describe('effects of the elevated level', () => {
  const sonnet: WorkRoute = { tier: 'standard', model: 'sonnet', effort: 'medium', reviewer: 'sonnet', lead_may_do: true, reason: 'x' };

  it('raises the reviewer to Opus, and never lowers a stronger one', () => {
    expect(withRiskReviewer(sonnet, true)).toMatchObject({ reviewer: 'opus' });
    expect(withRiskReviewer(sonnet, false)).toBe(sonnet);
    expect(withRiskReviewer({ ...sonnet, reviewer: 'fable' }, true).reviewer).toBe('fable');
  });

  it('routes a granted request of an elevated project with an Opus reviewer', async () => {
    const env = testEnv();
    const id = await delivered(env, 'pad-order', 60, 30);
    await delivered(env, 'pad-order', 70);
    await delivered(env, 'pad-order', 80);
    const fresh = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Thêm bộ lọc ngày' });
    await env.DB.prepare('UPDATE requests SET project_id = ? WHERE id = ?').bind('pad-order', fresh.id).run();
    expect((await routeAndRecord(env, { id: fresh.id, title: 'Thêm bộ lọc ngày', type: 'feature', priority: 'normal' }, NOW)).reviewer).toBe('sonnet');
    await refreshProjectRisk(env, NOW, 'pad-order');
    const route = await routeAndRecord(env, { id: fresh.id, title: 'Thêm bộ lọc ngày', type: 'feature', priority: 'normal' }, NOW);
    expect(route).toMatchObject({ reviewer: 'opus' });
    expect(route.reason).toContain('RT-1046');
    expect(id).toBeGreaterThan(0);
  });

  it('refuses a deliver without a live check, with guidance, and accepts it with one', async () => {
    const env = testEnv();
    const id = await delivered(env, 'pad-order', 60, 30);
    await delivered(env, 'pad-order', 70);
    await delivered(env, 'pad-order', 80);
    const plain = { verification: 'Đã đọc mã và chạy test, mọi tiêu chí đều đạt như mong đợi.' };
    const refused = await riskDeliverGap(env, id, plain, NOW);
    expect(refused).toContain('e2e hoặc probe');
    expect(refused).toContain('verification');
    expect(await riskDeliverGap(env, id, { verification: 'Nơi kiểm tra: https://pda.example.com/orders, lọc All trả đủ tenant.' }, NOW)).toBe('');
    expect(await riskDeliverGap(env, id, { verification: 'Chạy e2e trên bản đã deploy, thấy in đúng 3 phiếu cho từng món.' }, NOW)).toBe('');
    const refuse = async (verification: string) => expect(await riskDeliverGap(env, id, { verification }, NOW)).not.toBe('');
    await refuse('Chưa chạy e2e vì không có quyền truy cập bản deploy, chỉ chạy unit test.');
    await refuse('No probe run; PR https://github.com/x/y/pull/622 merged, tests green locally.');
    await refuse('Mở http://pda.example.com/orders thấy lọc đúng cho từng tenant, đủ tiêu chí.');
    await refuse('E2E: not run (no staging access), unit tests only for every criterion.');
    await refuse('Chưa thể chạy được e2e trên bản deploy, chỉ chạy vitest cho các tiêu chí.');
    await refuse('Bỏ qua e2e, chỉ chạy vitest và đọc mã cho từng tiêu chí của yêu cầu.');
    await refuse('Chưa kiểm tra trên https://pda.example.com/orders vì chưa deploy xong.');
    await refuse('MR https://gitlab.com/x/y/-/merge_requests/5 đã merge, test xanh trên máy.');
    await refuse('e2e'); // too short to say what was seen
  });

  it('does not refuse a normal project', async () => {
    const env = testEnv();
    const id = await delivered(env, 'pad-order', 60);
    expect(await riskDeliverGap(env, id, { verification: 'đã xem' }, NOW)).toBe('');
  });

  it('caps the batch and the session batches of an elevated project, from settings', async () => {
    const env = testEnv();
    await delivered(env, 'pad-order', 60, 30);
    await delivered(env, 'pad-order', 70);
    await delivered(env, 'pad-order', 80);
    expect(await riskCaps(env, 'pad-order')).toBeNull(); // not measured yet: normal
    await refreshProjectRisk(env, NOW, 'pad-order');
    expect(await riskCaps(env, 'pad-order')).toEqual({ batch_size: 1, session_batches: 2 });
    expect(await riskCaps(env, 'site-backup')).toBeNull();
    await setDispatchTuning(ctxOf(env, OWNER), { risk_batch_size: 2, risk_session_batches: 3 });
    expect(await riskCaps(env, 'pad-order')).toEqual({ batch_size: 2, session_batches: 3 });
  });
});
