import { describe, expect, it } from 'vitest';
import { parseMap, saveProjectMap } from '../src/services/projectMap';
import { IMPROVE_PREFIX, MAX_FILED, PAUSED_KEY, REFRESH_PREFIX, SLOT_KEY, isoWeek, runSelfAssess, scoreProject, weakest } from '../src/services/selfAssess';
import { getSetting, setSetting } from '../src/services/settings';
import { ctxOf, testEnv } from './d1';

const NOW = Date.parse('2026-11-25T10:00:00Z'); // 2026-W48
const OWNER = { kind: 'owner' as const, id: 'o', name: 'Owner', source: 'mcp' as const };
const SNAP = 'src/billing invoices table; Fly app api; mcp channel';

const good = () => parseMap({
  summary: 's', modules: [{ name: 'billing', path: 'src/billing', purpose: 'p' }], tables: [{ name: 'invoices', db: 'd' }],
  apis: [{ route: '/api', purpose: 'p' }], hosts: [{ name: 'api', kind: 'fly' }],
  links: [{ project: 'other', direction: 'both', via: 'mcp channel', data: 'bills' }], sensitive: [{ what: 'invoices', why: 'money' }],
  questions: Array.from({ length: 10 }, (_, i) => ({ q: `q${i}`, expect: ['invoices'] })),
});

async function projects(env: ReturnType<typeof testEnv>, ids: string[]) {
  await env.DB.prepare('UPDATE projects SET active = 0').run();
  for (const id of ids) {
    await env.DB.prepare(`INSERT OR REPLACE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at, github)
      VALUES (?, ?, 'sr', '', '', NULL, 1, 1, '2026-11-01T00:00:00.000Z', 'example-org/x')`).bind(id, id).run();
    await env.DB.prepare("INSERT OR REPLACE INTO project_knowledge (project_id, snapshot, commit_sha) VALUES (?, ?, 'abc')").bind(id, SNAP).run();
  }
}
const open = async (env: ReturnType<typeof testEnv>) =>
  (await env.DB.prepare('SELECT project_id, title, status FROM requests WHERE title LIKE ? OR title LIKE ? ORDER BY project_id')
    .bind(`${REFRESH_PREFIX}%`, `${IMPROVE_PREFIX}%`).all<{ project_id: string; title: string; status: string }>()).results;

describe('self-assessment score (RT-1166)', () => {
  it('scores 100 for a fresh, covered, linked map with a recent handover and 0 without a map', () => {
    const map = { project_id: 'p', version: 1, built_at: new Date(NOW - 86_400_000).toISOString(), built_by: '', commit_sha: 'abc', coverage: 100, map: good() };
    const input = { map, snapshot: SNAP, headSha: 'abc', summaryAt: new Date(NOW).toISOString(), lastAcceptAt: new Date(NOW - 3600_000).toISOString(), linkedBack: 1, now: NOW };
    expect(scoreProject('p', input).score).toBe(100);
    const none = scoreProject('p', { ...input, map: null, lastAcceptAt: new Date(NOW - 5 * 86_400_000).toISOString(), summaryAt: null });
    expect(none).toMatchObject({ score: 0, has_map: false });
    expect(weakest(none.parts)).toBe('coverage');
  });
  it('names the ISO week', () => { expect(isoWeek(NOW)).toBe('2026-W48'); });
});

describe('weekly self-assessment run', () => {
  it('files one refresh per project without a map, once per week, and skips stopped projects', async () => {
    const env = testEnv();
    await projects(env, ['a', 'b']);
    await env.DB.prepare("INSERT OR REPLACE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at, github) VALUES ('dead', 'dead', 'sr', '', '', NULL, 0, 1, '2026-11-01T00:00:00.000Z', 'example-org/d')").run();
    expect(await runSelfAssess(env, NOW)).toMatchObject({ scored: 2, filed: 2 });
    const rows = await open(env);
    expect(rows.map((r) => r.project_id)).toEqual(['a', 'b']);
    expect(rows.every((r) => r.title.startsWith(REFRESH_PREFIX) && r.status !== 'pending')).toBe(true);
    expect(await getSetting(env, SLOT_KEY)).toBe('2026-W48');
    expect(await runSelfAssess(env, NOW + 3600_000)).toMatchObject({ skipped: 'done_this_week' });
    expect(await open(env)).toHaveLength(2);
    const stored = await env.DB.prepare('SELECT COUNT(*) AS n FROM project_scorecards WHERE week = ?').bind('2026-W48').first<number>('n');
    expect(stored).toBe(2);
  });

  it('does not file for a project whose map is fresh and scores at least 90, and does not duplicate an open request', async () => {
    const env = testEnv();
    await projects(env, ['a', 'b']);
    await saveProjectMap(ctxOf(env, OWNER), { project_id: 'a', map: good() });
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) SELECT 1, 'x', 'owner', 'action:accept', '', ? WHERE EXISTS (SELECT 1 FROM requests WHERE id = 1)").bind(new Date(NOW - 7 * 86_400_000).toISOString()).run();
    await runSelfAssess(env, NOW);
    expect((await open(env)).map((r) => r.project_id)).toEqual(['b']);
    await setSetting(env, SLOT_KEY, '', new Date(NOW).toISOString());
    await runSelfAssess(env, NOW + 1000);
    expect(await open(env)).toHaveLength(1);
  });

  it('keeps at most MAX_FILED open and leaves the week open until the rest are filed', async () => {
    const env = testEnv();
    const ids = Array.from({ length: MAX_FILED + 2 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    await projects(env, ids);
    expect(await runSelfAssess(env, NOW)).toMatchObject({ filed: MAX_FILED });
    expect(await getSetting(env, SLOT_KEY)).toBe('');
    await env.DB.prepare("UPDATE requests SET status = 'accepted' WHERE title LIKE ?").bind(`${REFRESH_PREFIX}%`).run();
    expect(await runSelfAssess(env, NOW + 3600_000)).toMatchObject({ filed: 2 });
    expect(await getSetting(env, SLOT_KEY)).toBe('2026-W48');
  });

  it('does nothing when paused', async () => {
    const env = testEnv();
    await projects(env, ['a']);
    await setSetting(env, PAUSED_KEY, '1', new Date(NOW).toISOString());
    expect(await runSelfAssess(env, NOW)).toMatchObject({ skipped: 'paused', filed: 0 });
    expect(await open(env)).toHaveLength(0);
  });
});
