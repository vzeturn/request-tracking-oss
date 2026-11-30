import { describe, expect, it } from 'vitest';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import { STANDARDS } from '../src/compliance/standards';
import type { Env } from '../src/env';
import { getPlatformReview } from '../src/mcp/platformTools';
import { TOOLS } from '../src/mcp/tools';
import { DESIGN_KNOWLEDGE, KNOWLEDGE_AREAS, staleKnowledge } from '../src/platform/designKnowledge';
import { DIMENSIONS } from '../src/platform/rubric';
import { assessmentOf, latestAssessment, loadLessons, mergeLessons, platformReviewText } from '../src/services/platformReview';
import { runSelfImprove } from '../src/services/selfImprove';
import type { Ctx } from '../src/services/context';
import { OWNER, testEnv } from './d1';

type Raw = { exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const MONDAY = Date.parse('2026-11-16T02:00:00Z');

function fakeClient(body: unknown) {
  const calls: Array<Record<string, unknown>> = [];
  const reply: OpsResponse = { stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 200 }, content: [{ type: 'text', text: JSON.stringify(body) }] };
  const client: OpsClient = { beta: { messages: { create: async (params) => { calls.push(params as unknown as Record<string, unknown>); return reply; } } } };
  return { client, calls };
}

describe('design knowledge and rubric', () => {
  it('has unique ids, sources and known areas; every rubric reference resolves', () => {
    const ids = DESIGN_KNOWLEDGE.map((k) => k.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const k of DESIGN_KNOWLEDGE) {
      expect(KNOWLEDGE_AREAS).toContain(k.area);
      expect(k.source).toMatch(/^https:\/\//);
      expect(k.principles.length).toBeGreaterThan(20);
    }
    for (const area of KNOWLEDGE_AREAS) expect(DESIGN_KNOWLEDGE.some((k) => k.area === area)).toBe(true);
    const known = new Set([...ids, ...STANDARDS.map((s) => s.id)]);
    for (const d of DIMENSIONS) for (const ref of d.refs) expect(known.has(ref), `${d.id} → ${ref}`).toBe(true);
    expect(new Set(DIMENSIONS.map((d) => d.group))).toEqual(new Set(['ui', 'function', 'engineering', 'vision']));
  });

  it('lists unchecked and overdue entries for review', () => {
    const now = staleKnowledge(new Date('2026-11-18T00:00:00Z'));
    const unchecked = DESIGN_KNOWLEDGE.filter((k) => !k.verified_at).map((k) => k.id);
    expect(now.map((k) => k.id)).toEqual(unchecked);
    expect(now.every((k) => k.reason === 'chưa đối chiếu nguồn')).toBe(true);
    const overdue = staleKnowledge(new Date('2027-12-01T00:00:00Z'));
    expect(overdue.map((k) => k.id)).toContain('pmbok');
    expect(overdue.find((k) => k.id === 'pmbok')?.reason).toContain('quá hạn rà soát');
    expect(staleKnowledge(new Date('2029-01-01T00:00:00Z')).length).toBe(DESIGN_KNOWLEDGE.length);
  });
});

describe('platform assessment', () => {
  it('keeps known dimensions once, clamps scores and averages them', () => {
    const a = assessmentOf('2026-11-16', [
      { dimension: 'ui_visual', score: 7, evidence: 'e', gap: '' },
      { dimension: 'ui_visual', score: 1, evidence: 'dup', gap: '' },
      { dimension: 'made_up', score: 2, evidence: 'e', gap: '' },
      { dimension: 'fn_ai', score: 2, evidence: 'e', gap: 'g' },
    ]);
    expect(a.scores.map((s) => [s.dimension, s.score])).toEqual([['ui_visual', 5], ['fn_ai', 2]]);
    expect(a.average).toBe(3.5);
    expect(assessmentOf('w', []).average).toBeNull();
  });

  it('merges lessons without repeats, newest first', () => {
    const old = [{ area: 'ux', lesson: 'Một bài học', source: 'x', week: 'w1' }];
    const merged = mergeLessons(old, [{ area: 'ux', lesson: ' một bài học ', source: 'y', week: 'w2' }, { area: 'software', lesson: 'Bài mới', source: 'z', week: 'w2' }]);
    expect(merged.map((l) => l.lesson)).toEqual(['Bài mới', 'Một bài học']);
  });

  it('builds the review text from the snapshot, flow numbers, knowledge and rubric', async () => {
    const env = testEnv();
    raw(env).exec(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
      VALUES ('request-tracking', 'Request Tracking', 'sr', '', '', NULL, 1, 50, '2026-11-01T00:00:00.000Z')`);
    raw(env).exec(`INSERT INTO project_knowledge (project_id, snapshot, commit_sha, snapshot_updated_at) VALUES ('request-tracking', '## README\nRequest Tracking SPA', 'abcdef1234567890', '2026-11-16T00:00:00Z')`);
    const text = await platformReviewText(env, MONDAY, '2026-11-09');
    expect(text).toContain('Request Tracking SPA');
    expect(text).toContain('abcdef123456');
    expect(text).toContain('ui_access');
    expect(text).toContain('[nielsen-heuristics]');
    expect(text).toContain('Yêu cầu mới:');
  });

  it('weekly run scores the platform, keeps lessons and exposes them over MCP', async () => {
    const env = testEnv({ ANTHROPIC_API_KEY: 'sk-test' });
    const { client, calls } = fakeClient({
      assessment: [{ dimension: 'ui_access', score: 3, evidence: 'Có focus ring, vùng chạm 44 px.', gap: 'Chưa kiểm bằng trình đọc màn hình [wcag-22].' }],
      lessons: [{ area: 'ux', lesson: 'Hiển thị lý do AI giữ lại yêu cầu ngay trên thẻ.', source: 'human-ai-interaction' }],
      proposals: [],
    });
    const run = await runSelfImprove(env, MONDAY, client);
    expect(run.skipped).toBe('');
    expect(String((calls[0]!.messages as Array<{ content: string }>)[0]!.content)).toContain('TỰ ĐÁNH GIÁ NỀN TẢNG');
    expect(String(calls[0]!.system)).toContain('Nâng cấp nền tảng');
    expect(await latestAssessment(env)).toMatchObject({ week: '2026-11-16', average: 3 });
    expect((await loadLessons(env))[0]).toMatchObject({ area: 'ux', week: '2026-11-16' });
    const ctx = { env, actor: OWNER } as unknown as Ctx;
    const review = (await getPlatformReview(ctx, {})) as Record<string, unknown>;
    expect(review.assessment).toMatchObject({ scores: [{ dimension: 'ui_access', score: 3 }] });
    expect(String(review.knowledge)).toContain('Thiết kế phần mềm');
    expect(await getPlatformReview(ctx, { area: 'project' })).toMatchObject({ area: 'Thiết kế, quản lý dự án' });
    expect(TOOLS.some((t) => t.name === 'get_platform_review')).toBe(true);
  });
});
