import { describe, expect, it } from 'vitest';
import {
  downgradeRoute, levelOf, projectAtCap, projectCostFindings, projectCostTable, setProjectCostCap, DEFAULT_WEEK_USD,
} from '../src/services/projectCostCap';
import { testEnv } from './d1';

const NOW = Date.parse('2026-11-25T05:00:00Z');
const DAY = '2026-11-25';

async function seed(env: ReturnType<typeof testEnv>, project: string | null, usd: number, session: string, day = DAY): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO ai_session_usage (session_id, day, slot, model, machine, project_id, list_cost_usd, received_at)
     VALUES (?, ?, 0, 'claude-sonnet-5-5', 'cloud-a1', ?, ?, ?)`,
  ).bind(session, day, project, usd, new Date(NOW).toISOString()).run();
}

describe('project AI cost caps (RT-1176)', () => {
  it('maps percentages to levels at 70/90/100', () => {
    expect([69, 70, 89, 90, 99, 100].map(levelOf)).toEqual(['ok', 'warn', 'warn', 'critical', 'critical', 'capped']);
  });

  it('lists every project with week/month cost and raises 70/90/100% warnings', async () => {
    const env = testEnv();
    await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('cost-extra', 'Cost extra', '2026-01-01T00:00:00Z')").run();
    const ids = (await env.DB.prepare('SELECT id FROM projects ORDER BY id').all<{ id: string }>()).results.map((r) => r.id);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    await seed(env, ids[0], DEFAULT_WEEK_USD * 0.75, 's1');
    await seed(env, ids[1], DEFAULT_WEEK_USD * 0.95, 's2');
    await seed(env, ids[2], DEFAULT_WEEK_USD * 1.2, 's3');
    await seed(env, ids[2], 50, 's-old', '2026-11-10'); // outside the week, inside the month
    await seed(env, null, 5, 's-loose');
    const rows = await projectCostTable(env, NOW);
    expect(rows.filter((r) => r.project !== '').length).toBe(ids.length);
    const by = Object.fromEntries(rows.map((r) => [r.project, r]));
    expect([by[ids[0]].level, by[ids[1]].level, by[ids[2]].level]).toEqual(['warn', 'critical', 'capped']);
    expect(by[ids[2]].month_usd).toBeCloseTo(DEFAULT_WEEK_USD * 1.2 + 50, 2);
    expect(by[''].name).toBe('(chưa gán)');
    const findings = await projectCostFindings(env, NOW);
    expect(findings.map((f) => f.key).sort()).toEqual([`project_cost_${ids[0]}_warn`, `project_cost_${ids[1]}_critical`, `project_cost_${ids[2]}_capped`].sort());
    expect(await projectAtCap(env, ids[2], NOW)).toBe(true);
    expect(await projectAtCap(env, ids[0], NOW)).toBe(false);
  });

  it('attributes a session without project to the project of its requests', async () => {
    const env = testEnv();
    const req = await env.DB.prepare('SELECT id, project_id FROM requests LIMIT 1').first<{ id: number; project_id: string }>();
    if (!req) return;
    await seed(env, null, 12, 's-tied');
    await env.DB.prepare('INSERT INTO ai_session_requests (session_id, request_id, account, created_at) VALUES (?, ?, ?, ?)')
      .bind('s-tied', req.id, 'account-1', new Date(NOW).toISOString()).run();
    const row = (await projectCostTable(env, NOW)).find((r) => r.project === req.project_id);
    expect(row?.week_usd).toBe(12);
  });

  it('caps expire and are validated', async () => {
    const env = testEnv();
    const [project] = (await env.DB.prepare('SELECT id FROM projects LIMIT 1').all<{ id: string }>()).results;
    await seed(env, project.id, 30, 's-cap');
    await expect(setProjectCostCap(env, { project: project.id, week_usd: 40 }, NOW)).rejects.toThrow();
    await expect(setProjectCostCap(env, { project: project.id, until: '2026-11-30T00:00:00Z' }, NOW)).rejects.toThrow();
    await expect(setProjectCostCap(env, { project: 'nope', week_usd: 40, until: '2026-11-30T00:00:00Z' }, NOW)).rejects.toThrow();
    await setProjectCostCap(env, { project: project.id, week_usd: 40, until: '2026-11-30T00:00:00Z' }, NOW);
    expect((await projectCostTable(env, NOW)).find((r) => r.project === project.id)?.level).toBe('warn');
    const later = Date.parse('2026-12-01T00:00:00Z');
    expect((await projectCostTable(env, later)).find((r) => r.project === project.id)?.week_cap).toBe(DEFAULT_WEEK_USD);
  });

  it('downgrades one tier at the soft cap, never below Sonnet', () => {
    const base = { tier: 'hard', effort: 'high', lead_may_do: false, reason: 'r' } as const;
    expect(downgradeRoute({ ...base, model: 'opus', reviewer: 'opus' })).toMatchObject({ model: 'sonnet', reviewer: 'sonnet' });
    expect(downgradeRoute({ ...base, model: 'fable', reviewer: 'opus' })).toMatchObject({ model: 'opus', reviewer: 'sonnet' });
    const same = { ...base, model: 'sonnet', reviewer: 'sonnet' } as const;
    expect(downgradeRoute(same)).toBe(same);
    expect(downgradeRoute({ ...base, model: 'haiku', reviewer: 'sonnet' }).model).toBe('haiku');
  });
});
