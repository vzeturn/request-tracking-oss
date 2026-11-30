import { describe, expect, it } from 'vitest';
import { freshness, gradeMap, mapExcerpt, parseMap, saveProjectMap, getProjectMap, MAP_MAX_AGE_DAYS, type ProjectMapBody } from '../src/services/projectMap';
import { ctxOf, testEnv, PARTNER } from './d1';

const NOW = Date.parse('2026-11-25T10:00:00Z');
const SNAPSHOT = 'src/billing/invoice.ts invoices table bills; Fly app pms-api; calls padorder via mcp channel';

const body = (extra: Partial<ProjectMapBody> = {}): ProjectMapBody => parseMap({
  summary: 'PMS core',
  modules: [{ name: 'billing', path: 'src/billing', purpose: 'invoices' }],
  tables: [{ name: 'invoices', db: 'sql' }],
  apis: [{ route: '/api/bills', purpose: 'list' }],
  hosts: [{ name: 'pms-api', kind: 'fly' }],
  links: [{ project: 'pad-order', direction: 'both', via: 'mcp channel', data: 'orders' }],
  sensitive: [{ what: 'invoices', why: 'money' }],
  questions: Array.from({ length: 10 }, (_, i) => ({ q: `q${i}`, expect: i < 5 ? ['invoices'] : ['billing'] })),
  ...extra,
});

describe('project map grading (RT-1166)', () => {
  it('counts a question only when the map and the repository both contain every expected term', () => {
    const full = gradeMap(body(), SNAPSHOT);
    expect(full).toMatchObject({ sections: 6, questions: 10, verified: 10, percent: 100 });
    const quoted = gradeMap(body({ questions: Array.from({ length: 10 }, (_, i) => ({ q: `q${i}`, expect: ['invoices', 'not-in-code'] })) }), SNAPSHOT);
    expect(quoted.verified).toBe(0);
    expect(quoted.percent).toBe(50);
    expect(quoted.unverifiable).toHaveLength(10);
  });

  it('verifies nothing without a snapshot and demands at least 10 questions', () => {
    expect(gradeMap(body(), '').verified).toBe(0);
    const few = gradeMap(body({ questions: [{ q: 'one', expect: ['invoices'] }] }), SNAPSHOT);
    expect(few.verified).toBe(1);
    expect(few.percent).toBe(55);
  });

  it('rejects a map that carries a secret', () => {
    expect(() => parseMap({ modules: [{ name: 'x', path: 'p', purpose: 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' }] })).toThrow();
    expect(() => parseMap('not json')).toThrow();
  });
});

describe('project map freshness', () => {
  const built = (days: number, sha = 'abcdef1234567') => ({ built_at: new Date(NOW - days * 86_400_000).toISOString(), commit_sha: sha });
  it('is missing, fresh, stale by age or stale by a moved HEAD', () => {
    expect(freshness(null, 'x', NOW).state).toBe('missing');
    expect(freshness(built(1), 'abcdef1234567ff', NOW).state).toBe('fresh');
    expect(freshness(built(MAP_MAX_AGE_DAYS + 1), 'abcdef1234567', NOW).state).toBe('stale');
    expect(freshness(built(1), 'ffffffffffff', NOW).state).toBe('fresh'); // within the grace for work in progress
    expect(freshness(built(3), 'ffffffffffff', NOW).state).toBe('stale');
  });
});

async function seed() {
  const env = testEnv();
  for (const id of ['pms', 'pad-order']) {
    await env.DB.prepare(`INSERT OR REPLACE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at, github)
      VALUES (?, ?, 'sr', '', '', NULL, 1, 1, '2026-11-01T00:00:00.000Z', 'example-org/x')`).bind(id, id).run();
  }
  await env.DB.prepare('UPDATE projects SET active = 0 WHERE id NOT IN (?, ?)').bind('pms', 'pad-order').run();
  await env.DB.prepare("INSERT INTO project_knowledge (project_id, snapshot, commit_sha) VALUES ('pms', ?, 'abcdef1234567')").bind(SNAPSHOT).run();
  return env;
}

describe('project map storage', () => {
  const OWNER = { kind: 'owner' as const, id: 'o', name: 'Owner', source: 'mcp' as const };
  it('versions each save, grades on save and refuses non-staff', async () => {
    const env = await seed();
    const ctx = ctxOf(env, OWNER);
    const first = await saveProjectMap(ctx, { project_id: 'pms', map: body() });
    expect(first).toMatchObject({ version: 1, coverage: 100, commit_sha: 'abcdef1234567' });
    expect((await saveProjectMap(ctx, { project_id: 'pms', map: body() })).version).toBe(2);
    await expect(saveProjectMap(ctx, { project_id: 'nope', map: body() })).rejects.toThrow();
    await expect(saveProjectMap(ctx, { project_id: 'pms', map: {} })).rejects.toThrow();
    await expect(saveProjectMap(ctxOf(env, PARTNER), { project_id: 'pms', map: body() })).rejects.toThrow();
    const view = await getProjectMap(ctx, 'pms') as { freshness: { state: string }; coverage: { percent: number } };
    expect(view.freshness.state).toBe('fresh');
    expect(view.coverage.percent).toBe(100);
    const lines = await getProjectMap(ctx, '') as { project_id: string; freshness: string }[];
    expect(lines.map((l) => [l.project_id, l.freshness])).toEqual([['pad-order', 'missing'], ['pms', 'fresh']]);
  });

  it('loads the own project and its linked projects into the brief excerpt', async () => {
    const env = await seed();
    const ctx = ctxOf(env, OWNER);
    expect(await mapExcerpt(env, 'pms')).toBe('');
    await saveProjectMap(ctx, { project_id: 'pms', map: body() });
    await saveProjectMap(ctx, { project_id: 'pad-order', map: parseMap({ summary: 'PDA orders', modules: [{ name: 'orders', path: 'src', purpose: 'o' }], links: [{ project: 'pms', direction: 'both', via: 'mcp channel', data: 'bills' }] }) });
    const text = await mapExcerpt(env, 'pms');
    expect(text).toContain('Project map v1');
    expect(text).toContain('Modules: billing (src/billing)');
    expect(text).toContain('[pad-order] PDA orders | back-link: both via mcp channel');
  });
});
