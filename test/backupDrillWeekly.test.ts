import { describe, expect, it } from 'vitest';
import {
  DEADLINE_MS, DRILL_PROJECT, OVERDUE_PREFIX, PAUSED_KEY, TITLE_PREFIX, drillDescription, runBackupDrillWeekly, vietnamHour,
} from '../src/services/backupDrillWeekly';
import { setSetting } from '../src/services/settings';
import { testEnv } from './d1';

/** RT-1169: one approved backup drill request per ISO week in the D1 window; a drill not delivered in time files one urgent request. */

const MON_0230 = Date.parse('2026-11-29T19:30:00Z'); // Monday 02:30 Vietnam, ISO week 2026-W49
const MON_0130 = Date.parse('2026-11-29T18:30:00Z'); // Monday 01:30 Vietnam: before the window
const MON_1000 = Date.parse('2026-11-30T03:00:00Z'); // Monday 10:00 Vietnam: after the window
const TUE_0230 = Date.parse('2026-11-30T19:30:00Z'); // Tuesday 02:30 Vietnam, same week

async function setup() {
  const env = testEnv();
  await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES (?, ?, 'sr', '', '', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`).bind(DRILL_PROJECT, DRILL_PROJECT).run();
  const rows = async (prefix: string) => (await env.DB.prepare('SELECT id, status, priority, title, description FROM requests WHERE title LIKE ? ORDER BY id')
    .bind(`${prefix}%`).all<{ id: number; status: string; priority: string; title: string; description: string }>()).results;
  return { env, drills: () => rows(TITLE_PREFIX), alerts: () => rows(OVERDUE_PREFIX) };
}

describe('vietnamHour', () => {
  it('reads the hour of the Vietnam clock', () => {
    expect(vietnamHour(MON_0230)).toBe(2);
    expect(vietnamHour(MON_1000)).toBe(10);
  });
});

describe('drillDescription', () => {
  it('names the runner, the D1 window, the keys by name and the urgent request on failure', () => {
    const text = drillDescription('2026-W49', {
      PUBLIC_URL: 'https://hub.example',
      BACKUP_DRILL_KEYS: 'kit request-tracking `CHECKIN_DB_READONLY_URL`; kit shop-api `CLOUD_TEST_SQL_PASSWORD`',
      BACKUP_DRILL_NOTES: '`legacy-db` ghi "chưa diễn tập (pending)", không ghi là đạt.',
    });
    for (const word of ['scripts/backup-drill.mjs', '--open-rt', '02:00-05:00', 'https://hub.example/cloud/docker-host.sh', 'CHECKIN_DB_READONLY_URL', 'CLOUD_TEST_SQL_PASSWORD', 'urgent', 'RTO', 'RPO', 'legacy-db']) {
      expect(text).toContain(word);
    }
    expect(text).toContain('dòng lệnh: kit request-tracking `CHECKIN_DB_READONLY_URL`; kit shop-api `CLOUD_TEST_SQL_PASSWORD`.\n');
  });

  it('reads well without the deployment vars: neutral keys, no pending note', () => {
    const text = drillDescription('2026-W49', {});
    expect(text).toContain('http://localhost:8787/cloud/docker-host.sh');
    expect(text).toContain('scripts/backup-drill.targets.json nêu cho từng mục tiêu.');
    expect(text.split('\n').at(-1)).toMatch(/dọn dẹp\.$/);
  });
});

describe('weekly backup drill cron', () => {
  it('files one approved high-priority drill in the 02:00-05:00 window, once per week', async () => {
    const { env, drills } = await setup();
    expect(await runBackupDrillWeekly(env, MON_0130)).toMatchObject({ filed: null });
    expect(await runBackupDrillWeekly(env, MON_1000 - 7 * 86_400_000)).toMatchObject({ filed: null }); // previous week, outside window
    const run = await runBackupDrillWeekly(env, MON_0230);
    expect(run.filed).toEqual(expect.any(Number));
    expect(await runBackupDrillWeekly(env, MON_0230 + 600_000)).toMatchObject({ filed: null });
    expect(await runBackupDrillWeekly(env, TUE_0230)).toMatchObject({ filed: null });
    const rows = await drills();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: `${TITLE_PREFIX} 2026-W49`, status: 'approved', priority: 'high' });
    expect(rows[0].description).toContain('--open-rt');
  });

  it('catches up on a later day of the week when the hub missed the Monday window', async () => {
    const { env, drills } = await setup();
    expect((await runBackupDrillWeekly(env, TUE_0230)).filed).toEqual(expect.any(Number));
    expect((await drills())[0].title).toBe(`${TITLE_PREFIX} 2026-W49`);
  });

  it('files one urgent request when the drill is not delivered within the deadline', async () => {
    const { env, drills, alerts } = await setup();
    const { filed } = await runBackupDrillWeekly(env, MON_0230);
    const created = Date.parse((await env.DB.prepare('SELECT created_at FROM requests WHERE id = ?').bind(filed).first<{ created_at: string }>())!.created_at);
    expect((await runBackupDrillWeekly(env, created + DEADLINE_MS - 60_000)).overdue).toBeNull();
    const late = await runBackupDrillWeekly(env, created + DEADLINE_MS + 60_000);
    expect(late.overdue).toEqual(expect.any(Number));
    expect(await runBackupDrillWeekly(env, created + DEADLINE_MS + 3_600_000)).toMatchObject({ overdue: null });
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    const code = `RT-${String(filed).padStart(4, '0')}`;
    expect(rows[0]).toMatchObject({ title: `${OVERDUE_PREFIX} 2026-W49 (${code})`, status: 'approved', priority: 'urgent' });
    expect(rows[0].description).toContain(code);
    expect(await drills()).toHaveLength(1);
  });

  it('raises nothing for a delivered drill', async () => {
    const { env, alerts } = await setup();
    const { filed } = await runBackupDrillWeekly(env, MON_0230);
    await env.DB.prepare("UPDATE requests SET status = 'delivered' WHERE id = ?").bind(filed).run();
    const created = Date.parse((await env.DB.prepare('SELECT created_at FROM requests WHERE id = ?').bind(filed).first<{ created_at: string }>())!.created_at);
    expect((await runBackupDrillWeekly(env, created + DEADLINE_MS + 60_000)).overdue).toBeNull();
    expect(await alerts()).toHaveLength(0);
  });

  it('files nothing while paused', async () => {
    const { env, drills } = await setup();
    await setSetting(env, PAUSED_KEY, '1', new Date(MON_0230).toISOString());
    expect(await runBackupDrillWeekly(env, MON_0230)).toMatchObject({ skipped: 'paused', filed: null });
    expect(await drills()).toHaveLength(0);
  });
});
