import { describe, expect, it } from 'vitest';
import { normalisePattern } from '../src/ai/lessons';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import { ACCEPTOR } from '../src/services/aiLoop';
import { CALLS_PER_DAY, CURSOR_KEY, briefLessons, lessonBook, lessonsText, runLessons, sourceOf } from '../src/services/lessons';
import { createRequest } from '../src/services/requests';
import { getSetting, setSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0507: every reopen, AI send-back and stall fix becomes one lesson; a pattern on 3 requests files a fix. */

function fakeClient(answers: unknown[]): OpsClient & { calls: number } {
  const client = {
    calls: 0,
    beta: { messages: { create: async () => {
      client.calls += 1;
      return {
        stop_reason: 'end_turn', usage: { input_tokens: 800, output_tokens: 120 },
        content: [{ type: 'text', text: JSON.stringify(answers.shift()) }],
      } as unknown as OpsResponse;
    } } },
  };
  return client as OpsClient & { calls: number };
}

const lesson = (pattern: string, target = 'rule') => ({
  pattern, title: 'Bàn giao thiếu ảnh trước/sau', cause: 'Phiên không chụp ảnh.', rule: 'Chụp ảnh trước và sau khi sửa UI.', target,
});

const NOW = Date.parse('2026-11-21T10:00:00Z');

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret' } as never);
  await env.DB.prepare(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/Projects/request-tracking', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`).run();
  const ids: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `${FEATURE.title} ${i}` });
    await act(ctxOf(env, OWNER), created.id, 'approve');
    ids.push(created.id);
  }
  // Learn only from the events this test writes.
  const max = await env.DB.prepare('SELECT MAX(id) AS id FROM events').first<{ id: number }>();
  await setSetting(env, CURSOR_KEY, String(max?.id ?? 0), new Date(NOW).toISOString());
  const event = async (requestId: number, kind: string, actor: string, detail = '') => env.DB.prepare(
    'INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(requestId, actor, 'owner', kind, detail, new Date(NOW).toISOString()).run();
  return { env, ids, event };
}

describe('lesson book', () => {
  it('classifies the event source', () => {
    expect(sourceOf({ kind: 'action:reopen', actor: ACCEPTOR.name })).toBe('sendback');
    expect(sourceOf({ kind: 'action:reopen', actor: 'Chủ dự án' })).toBe('reopen');
    expect(sourceOf({ kind: 'health_fix', actor: 'AI hub (tự kiểm tra)' })).toBe('health_fix');
    expect(sourceOf({ kind: 'action:approve', actor: 'x' })).toBeNull();
  });

  it('normalises model slugs', () => {
    expect(normalisePattern(' Missing Screenshots! ')).toBe('missing-screenshots');
    expect(normalisePattern('Thiếu ảnh đối chiếu')).toBe('thieu-anh-doi-chieu');
    expect(normalisePattern('--')).toBe('');
  });

  it('writes one lesson per reopen in one run and files a fix at the third repeat', async () => {
    const { env, ids, event } = await setup();
    for (const id of ids) await event(id, 'action:reopen', ACCEPTOR.name);
    const client = fakeClient([lesson('missing-screenshots'), lesson('Missing Screenshots'), lesson('missing-screenshots')]);
    const report = await runLessons(env, NOW, client);
    expect(report).toMatchObject({ events: 3, lessons: 3, calls: 3 });
    expect(client.calls).toBe(3);
    expect(report.filed).toHaveLength(1);
    const fix = await env.DB.prepare('SELECT project_id, title, origin FROM requests WHERE id = ?').bind(report.filed[0]).first<{ project_id: string; title: string; origin: string }>();
    expect(fix).toMatchObject({ project_id: 'request-tracking', origin: 'ai_grant' });
    const pattern = await env.DB.prepare("SELECT hits, fix_request_id FROM lesson_patterns WHERE pattern = 'missing-screenshots'").first<{ hits: number; fix_request_id: number }>();
    expect(pattern).toEqual({ hits: 3, fix_request_id: report.filed[0] });
    const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'lesson'").first<{ n: number }>();
    expect(usage?.n).toBe(3);

    // The next run sees nothing new and files nothing again.
    const again = await runLessons(env, NOW + 300_000, fakeClient([]));
    expect(again).toMatchObject({ events: 0, calls: 0, filed: [] });

    // The next session's brief carries the rule.
    const brief = await briefLessons(env, 'pad-order');
    expect(brief[0]).toMatchObject({ pattern: 'missing-screenshots', hits: 3 });
    expect(lessonsText(brief)).toContain('Chụp ảnh trước và sau');
    expect((await lessonBook(env, 'pad-order', NOW)).lessons).toHaveLength(3);
  });

  it('counts a pattern once per request', async () => {
    const { env, ids, event } = await setup();
    await event(ids[0], 'action:reopen', 'Chủ dự án');
    await event(ids[0], 'action:reopen', 'Chủ dự án');
    await event(ids[1], 'action:reopen', 'Chủ dự án');
    const report = await runLessons(env, NOW, fakeClient([lesson('scope-gap'), lesson('scope-gap'), lesson('scope-gap')]));
    expect(report.lessons).toBe(3);
    expect(report.filed).toEqual([]);
    const pattern = await env.DB.prepare("SELECT hits FROM lesson_patterns WHERE pattern = 'scope-gap'").first<{ hits: number }>();
    expect(pattern?.hits).toBe(2);
  });

  it('reuses a learned health fix without a call and files hub fixes on the hub', async () => {
    const { env, ids, event } = await setup();
    const detail = 'Gỡ khoá treo của phiên đã mất';
    await event(ids[0], 'health_fix', 'AI hub (tự kiểm tra)', detail);
    await event(ids[1], 'health_fix', 'AI hub (tự kiểm tra)', detail);
    const client = fakeClient([lesson('stale-claim', 'health_check')]);
    const report = await runLessons(env, NOW, client);
    expect(report).toMatchObject({ events: 2, lessons: 2, calls: 1, reused: 1 });
    const rows = await env.DB.prepare("SELECT project_id, cost_usd FROM lessons WHERE pattern = 'stale-claim' ORDER BY id").all<{ project_id: string; cost_usd: number }>();
    expect(rows.results.map((r: { project_id: string }) => r.project_id)).toEqual(['request-tracking', 'request-tracking']);
    expect(rows.results[1].cost_usd).toBe(0);
  });

  it('counts a hub rule pattern across projects and files the fix on the hub', async () => {
    const { env, ids, event } = await setup();
    for (const [i, project] of [[1, 'spa-membership'], [2, 'acme-checkin']] as const) {
      await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
        VALUES (?, ?, 'sr', '', '', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`).bind(project, project).run();
      await env.DB.prepare('UPDATE requests SET project_id = ? WHERE id = ?').bind(project, ids[i]).run();
    }
    for (const id of ids) await event(id, 'action:reopen', ACCEPTOR.name);
    const report = await runLessons(env, NOW, fakeClient([lesson('missing-evidence'), lesson('missing-evidence', 'brief'), lesson('missing-evidence')]));
    expect(report.filed).toHaveLength(1);
    const row = await env.DB.prepare("SELECT project_id, hits FROM lesson_patterns WHERE pattern = 'missing-evidence'").first<{ project_id: string; hits: number }>();
    expect(row).toEqual({ project_id: 'request-tracking', hits: 3 });
    // Each project's brief still shows the rule its own lessons taught.
    expect((await briefLessons(env, 'spa-membership'))[0]).toMatchObject({ pattern: 'missing-evidence', hits: 1 });
    expect((await lessonBook(env, 'acme-checkin', NOW)).patterns).toHaveLength(1);
  });

  it('keeps a code pattern on its project', async () => {
    const { env, ids, event } = await setup();
    for (const id of ids) await event(id, 'action:reopen', 'Chủ dự án');
    const report = await runLessons(env, NOW, fakeClient([lesson('null-total', 'code'), lesson('null-total', 'code'), lesson('null-total', 'code')]));
    const fix = await env.DB.prepare('SELECT project_id FROM requests WHERE id = ?').bind(report.filed[0]).first<{ project_id: string }>();
    expect(fix?.project_id).toBe('pad-order');
  });

  it('stops at the daily cap and keeps the event for later', async () => {
    const { env, ids, event } = await setup();
    await setSetting(env, 'lessons_calls', JSON.stringify({ day: '2026-11-21', n: CALLS_PER_DAY }), new Date(NOW).toISOString());
    const before = await getSetting(env, CURSOR_KEY);
    await event(ids[0], 'action:reopen', 'Chủ dự án');
    const report = await runLessons(env, NOW, fakeClient([lesson('x-pattern')]));
    expect(report).toMatchObject({ events: 0, calls: 0, skipped: 1 });
    expect(await getSetting(env, CURSOR_KEY)).toBe(before);
    // No key: same, nothing lost.
    expect((await runLessons(env, NOW, null)).skipped).toBe(1);
  });
});
