import { describe, expect, it } from 'vitest';
import { setSetting } from '../src/services/settings';
import { PAUSED_KEY, TITLE_PREFIX, guideDescription, runCustomerGuide } from '../src/services/customerGuide';
import { testEnv } from './d1';

/** RT-1179: one approved guide/changelog request per project every Monday (Vietnam time); never twice in a week, pausable. */

const MONDAY = Date.parse('2026-11-23T03:00:00Z');
const WEDNESDAY = Date.parse('2026-11-25T03:00:00Z');
/** The UI projects of the deployment these fixtures model (var UI_REVIEW_PROJECTS). */
const UI_PROJECTS = ['sea-pms', 'pad-order', 'acme-checkin', 'harbor-membership', 'spa-membership', 'acme-einvoice'];

async function setup() {
  const env = testEnv({ UI_REVIEW_PROJECTS: UI_PROJECTS.join(',') });
  for (const id of UI_PROJECTS) {
    await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
      VALUES (?, ?, 'sr', '', '', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`).bind(id, id).run();
  }
  const rows = async () => (await env.DB.prepare('SELECT project_id, status, title, description FROM requests WHERE title LIKE ? ORDER BY id')
    .bind(`${TITLE_PREFIX}%`).all<{ project_id: string; status: string; title: string; description: string }>()).results;
  return { env, rows };
}

describe('guideDescription', () => {
  it('names the project, both files and the Vietnamese requirement', () => {
    const text = guideDescription('sea-pms', '2026-W48');
    for (const word of ['sea-pms', 'HUONG_DAN.md', 'NHAT_KY.md', 'tiếng Việt']) expect(text).toContain(word);
  });
});

describe('weekly customer guide cron', () => {
  it('files one approved request per project on Monday', async () => {
    const { env, rows } = await setup();
    expect(await runCustomerGuide(env, MONDAY)).toMatchObject({ week: '2026-W48', failed: [] });
    const found = await rows();
    expect(found.map((r) => r.project_id).sort()).toEqual([...UI_PROJECTS].sort());
    for (const row of found) {
      expect(row.title).toBe(`${TITLE_PREFIX} 2026-W48`);
      expect(row.status).toBe('approved');
    }
  });

  it('does nothing mid-week and files nothing twice in a week', async () => {
    const { env, rows } = await setup();
    expect(await runCustomerGuide(env, WEDNESDAY)).toEqual({ skipped: 'not_monday' });
    await runCustomerGuide(env, MONDAY);
    expect(await runCustomerGuide(env, MONDAY + 3_600_000)).toEqual({ skipped: 'done' });
    expect(await rows()).toHaveLength(UI_PROJECTS.length);
  });

  it('is paused by the setting', async () => {
    const { env, rows } = await setup();
    await setSetting(env, PAUSED_KEY, '1', '2026-11-01T00:00:00Z');
    expect(await runCustomerGuide(env, MONDAY)).toEqual({ skipped: 'paused' });
    expect(await rows()).toHaveLength(0);
  });
});
