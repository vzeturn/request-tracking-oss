import { describe, expect, it } from 'vitest';
import { setSetting } from '../src/services/settings';
import { PAUSED_KEY, TITLE_PREFIX, WEEK_KEY, reviewDescription, runUiReview, vietnamWeek } from '../src/services/uiReview';
import { testEnv } from './d1';

/** RT-1173: one approved UI review request per UI project every Monday (Vietnam time); never twice in a week, pausable. */

const MONDAY = Date.parse('2026-11-23T03:00:00Z'); // 10:00 Vietnam, ISO week 2026-W48
const WEDNESDAY = Date.parse('2026-11-25T03:00:00Z');
const NEXT_MONDAY = Date.parse('2026-11-30T03:00:00Z');
/** The UI projects of the deployment these fixtures model (var UI_REVIEW_PROJECTS). */
const UI_PROJECTS = ['sea-pms', 'pad-order', 'acme-checkin', 'harbor-membership', 'spa-membership', 'acme-einvoice'];

async function setup(projects: string[] = UI_PROJECTS, vars: Parameters<typeof testEnv>[0] = { UI_REVIEW_PROJECTS: UI_PROJECTS.join(',') }) {
  const env = testEnv(vars);
  for (const id of projects) {
    await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
      VALUES (?, ?, 'sr', '', '', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`).bind(id, id).run();
  }
  const reviews = async () => (await env.DB.prepare('SELECT id, project_id, status, origin, description, title FROM requests WHERE title LIKE ? ORDER BY id')
    .bind(`${TITLE_PREFIX}%`).all<{ id: number; project_id: string; status: string; origin: string; description: string; title: string }>()).results;
  return { env, reviews };
}

describe('vietnamWeek', () => {
  it('names the ISO week of the Vietnam day and flags Monday', () => {
    expect(vietnamWeek(MONDAY)).toEqual({ week: '2026-W48', monday: true });
    expect(vietnamWeek(WEDNESDAY)).toEqual({ week: '2026-W48', monday: false });
    // Sunday 17:30 UTC is already Monday 00:30 in Vietnam.
    expect(vietnamWeek(Date.parse('2026-11-29T17:30:00Z'))).toEqual({ week: '2026-W49', monday: true });
    // Year boundary: 2027-01-01 belongs to ISO week 53 of 2026.
    expect(vietnamWeek(Date.parse('2027-01-01T05:00:00Z')).week).toBe('2026-W53');
  });
});

describe('reviewDescription', () => {
  it('names the three criteria and asks for before and after images', () => {
    const text = reviewDescription('sea-pms', '2026-W48');
    for (const word of ['Bố cục', 'Khoảng trống', 'Nhất quán', 'ảnh TRƯỚC', 'ảnh SAU', 'sea-pms']) expect(text).toContain(word);
  });
});

describe('weekly UI review cron', () => {
  it('files one approved request per UI project on Monday, with the week in the title', async () => {
    const { env, reviews } = await setup();
    const run = await runUiReview(env, MONDAY);
    expect(run).toMatchObject({ week: '2026-W48', failed: [] });
    const rows = await reviews();
    expect(rows.map((r) => r.project_id).sort()).toEqual([...UI_PROJECTS].sort());
    for (const row of rows) {
      expect(row.title).toBe(`${TITLE_PREFIX} 2026-W48`);
      expect(row.status).toBe('approved');
      expect(row.description).toContain('ảnh SAU');
    }
  });

  it('does nothing mid-week and files nothing twice in the same week', async () => {
    const { env, reviews } = await setup();
    expect(await runUiReview(env, WEDNESDAY)).toEqual({ skipped: 'not_monday' });
    expect(await reviews()).toHaveLength(0);
    await runUiReview(env, MONDAY);
    expect(await runUiReview(env, MONDAY + 3_600_000)).toEqual({ skipped: 'done' });
    expect(await reviews()).toHaveLength(UI_PROJECTS.length);
  });

  it('skips a project whose earlier review is still open and files it again the next week once closed', async () => {
    const { env, reviews } = await setup(['sea-pms', 'pad-order']);
    await setSetting(env, 'ui_review_projects', 'sea-pms,pad-order', '2026-11-01T00:00:00Z');
    await runUiReview(env, MONDAY);
    const [first] = await reviews();
    await env.DB.prepare("UPDATE requests SET status = 'accepted' WHERE id = ?").bind(first!.id).run();
    const next = await runUiReview(env, NEXT_MONDAY);
    expect(next).toMatchObject({ week: '2026-W49', existing: ['pad-order'] });
    expect((await reviews()).filter((r) => r.title.endsWith('W49')).map((r) => r.project_id)).toEqual(['sea-pms']);
  });

  it('skips a project the hub does not know and still closes the week', async () => {
    const { env, reviews } = await setup(['sea-pms']);
    await setSetting(env, 'ui_review_projects', 'sea-pms,not-a-project', '2026-11-01T00:00:00Z');
    const run = await runUiReview(env, MONDAY);
    expect(run).toMatchObject({ filed: [{ project: 'sea-pms' }], existing: ['not-a-project'] });
    expect(await reviews()).toHaveLength(1);
    expect((await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(WEEK_KEY).first<string>('value'))).toBe('2026-W48');
  });

  it('files nothing when neither the setting nor UI_REVIEW_PROJECTS names a project', async () => {
    const { env, reviews } = await setup(UI_PROJECTS, {});
    expect(await runUiReview(env, MONDAY)).toMatchObject({ filed: [], failed: [] });
    expect(await reviews()).toHaveLength(0);
  });

  it('is paused by the setting', async () => {
    const { env, reviews } = await setup();
    await setSetting(env, PAUSED_KEY, '1', '2026-11-01T00:00:00Z');
    expect(await runUiReview(env, MONDAY)).toEqual({ skipped: 'paused' });
    expect(await reviews()).toHaveLength(0);
  });
});
