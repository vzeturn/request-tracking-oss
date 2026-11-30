import { describe, expect, it } from 'vitest';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { itemStatus, loadRoadmap, MAX_AUTO_ROADMAP, roadmapText, roadmapView } from '../src/services/roadmap';
import { runSelfImprove } from '../src/services/selfImprove';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

type Raw = { exec: (sql: string) => void; prepare: (sql: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const MONDAY = Date.parse('2026-11-23T02:00:00Z');

function env(): Env {
  const e = testEnv({ OPS_VAULT_KEY: VAULT_KEY, ANTHROPIC_API_KEY: 'sk-test' });
  raw(e).exec(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/Projects/request-tracking', NULL, 1, 2, '2026-11-01T00:00:00.000Z')`);
  return e;
}

function addRequest(e: Env, id: number, status: string, waitingOn = ''): void {
  raw(e).exec(`INSERT INTO requests (id, project_id, type, title, priority, description, status, waiting_on, requester_email, requester_name, created_at, updated_at)
    VALUES (${id}, 'request-tracking', 'feature', 'Việc số ${id}', 'normal', 'Mô tả việc số ${id} đủ dài để hợp lệ.', '${status}', '${waitingOn}', 'x', 'x', '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z')`);
}

const reply = (body: unknown): OpsResponse => ({ content: [{ type: 'text', text: JSON.stringify(body) }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 } } as unknown as OpsResponse);
function client(body: unknown): { client: OpsClient; prompts: string[] } {
  const prompts: string[] = [];
  return { prompts, client: { beta: { messages: { create: async (p) => { prompts.push(String((p as { messages: Array<{ content: string }> }).messages[0]!.content)); return reply(body); } } } } };
}
const ITEM = (title: string, stage: number, extra: Record<string, unknown> = {}) => ({
  project_id: 'request-tracking', title, description: `Việc lộ trình ${title} có số đo làm căn cứ.`, business_reason: 'Mở lại 12% tuần qua.',
  acceptance_criteria: 'Đo được.', owner_provides: '', priority: 'normal', roadmap_stage: stage, tags: ['f:tự học'], ...extra,
});

describe('living roadmap (RT-0556)', () => {
  it('computes item status from the linked requests', () => {
    const r = (status: string, waiting_on = '') => ({ id: 1, title: 't', status, waiting_on });
    expect(itemStatus([])).toEqual({ status: 'new', waiting_on: '' });
    expect(itemStatus([r('accepted'), r('cancelled')]).status).toBe('done');
    expect(itemStatus([r('accepted'), r('in_progress')]).status).toBe('doing');
    expect(itemStatus([r('in_progress', 'owner'), r('approved')])).toEqual({ status: 'wait', waiting_on: 'owner' });
    expect(itemStatus([r('approved')]).status).toBe('todo');
    expect(itemStatus([r('submitted')]).status).toBe('proposed');
  });

  it('serves the seeded roadmap with live status, only to the owner and agents', async () => {
    const e = env();
    addRequest(e, 503, 'accepted'); addRequest(e, 505, 'in_progress'); addRequest(e, 900, 'in_progress', 'scheduled');
    const rm = await roadmapView(ctxOf(e, OWNER));
    expect(rm.artifact_url).toBe('');
    expect((await roadmapView(ctxOf({ ...e, ROADMAP_ARTIFACT_URL: 'https://artifact.test/r' } as Env, OWNER))).artifact_url).toBe('https://artifact.test/r');
    expect(rm.stages.map((s) => s.seq)).toEqual([0, 1, 2, 3]);
    expect(rm.total).toBe(22);
    const first = rm.stages[0]!.items[0]!;
    expect(first.status).toBe('done');
    const r505 = rm.stages[1]!.items.find((i) => i.requests.some((x) => x.id === 505))!;
    expect(r505).toMatchObject({ status: 'doing', text: 'Việc số 505' });
    expect(rm.off_roadmap.map((r) => r.id)).toEqual([900]);
    expect(rm.current_stage).toBe(0);
    expect(rm.stages.flatMap((s) => s.items).every((i) => i.text.length > 0)).toBe(true);
    await expect(roadmapView(ctxOf(e, AGENT))).resolves.toBeTruthy();
    await expect(roadmapView(ctxOf(e, PARTNER))).rejects.toThrow();
  });

  it('opens the next stage when the last one runs low and approves at most a few items itself', async () => {
    const e = env();
    for (const id of [523, 524, 525, 526]) addRequest(e, id, 'accepted');
    expect((await loadRoadmap(e)).needs_next_stage).toBe(true);
    const items = [ITEM('Đo tỉ lệ mở lại theo dự án', -1), ITEM('Tự chấm điểm thang 100 hằng tuần', -1), ITEM('Gợi ý ước lượng từ lịch sử giao', -1),
      ITEM('Thuê dịch vụ giám sát trả phí', -1, { needs_owner: true }), ITEM('Bảng điều khiển chi phí AI theo tuần', 2)];
    const { client: c, prompts } = client({ next_stage: { name: 'Chặng 4', horizon: '12–18 tháng', theme: 'Tự vận hành', gate: 'Thang 100 ≥ 90' }, proposals: items });
    const run = await runSelfImprove(e, MONDAY, c);
    expect(prompts[0]).toContain('CHẶNG CUỐI CÒN DƯỚI');
    expect(run.filed).toHaveLength(5);
    const rows = raw(e).prepare(`SELECT status, origin, decided_by FROM requests WHERE id IN (${run.filed.join(',')}) ORDER BY id`).all() as Array<Record<string, string>>;
    expect(rows.filter((r) => r.status === 'approved')).toHaveLength(MAX_AUTO_ROADMAP);
    expect(rows.every((r) => r.origin === 'ai_roadmap')).toBe(true);
    const rm = await loadRoadmap(e);
    const stage4 = rm.stages.at(-1)!;
    expect(stage4).toMatchObject({ seq: 4, name: 'Chặng 4', origin: 'ai', total: 4 });
    expect(stage4.items.find((i) => i.text.includes('trả phí'))!.status).toBe('proposed');
    expect(rm.stages[2]!.items.at(-1)!.text).toContain('chi phí AI');
    expect(rm.stages[2]!.items.at(-1)!.status).toBe('proposed');
    expect(roadmapText(rm)).toContain('Chặng 4');
  });

  it('leaves non-roadmap proposals and other projects off the roadmap', async () => {
    const e = env();
    const { client: c } = client({ proposals: [ITEM('Đề xuất thường không thuộc lộ trình', 0), ITEM('Đề xuất cho dự án khác lạc vào', 2, { project_id: 'pad-order' })] });
    const run = await runSelfImprove(e, MONDAY, c);
    expect(run.filed).toHaveLength(2);
    expect((await loadRoadmap(e)).total).toBe(22);
    const origins = raw(e).prepare(`SELECT origin, status FROM requests WHERE id IN (${run.filed.join(',')})`).all() as Array<Record<string, string>>;
    expect(origins.every((r) => r.origin === 'ai_self' && r.status === 'submitted')).toBe(true);
  });
});
