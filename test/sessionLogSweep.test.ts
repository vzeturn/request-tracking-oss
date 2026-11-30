import { afterEach, describe, expect, it, vi } from 'vitest';
import { setSetting } from '../src/services/settings';
import { recordSessionLog } from '../src/services/sessionLogs';
import { runSessionLogSweep, sweepSessionLogs, THRESHOLD_SETTING } from '../src/services/sessionLogSweep';
import { testEnv } from './d1';

afterEach(() => vi.restoreAllMocks());
const quiet = (): void => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
};
const now = Date.parse('2026-11-26T08:00:00Z');
const denial = { kind: 'auto_mode_block', subject: 'Undermining Oversight', detail: 'curl -X POST hub' };

async function seed(env: ReturnType<typeof testEnv>, n: number): Promise<void> {
  await env.DB.prepare("INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/Projects/request-tracking', 1, 100, '2026-11-01T00:00:00.000Z')").run();
  for (let i = 0; i < n; i++) {
    await recordSessionLog(env, i % 2 ? 'account-1' : 'account-2', { outcome: 'denied', signals: [denial] }, now - (i + 1) * 60_000);
  }
  // Older than 24 hours: not counted.
  await recordSessionLog(env, 'account-1', { outcome: 'denied', signals: [denial] }, now - 2 * 86_400_000);
}

describe('session log sweep (RT-1304)', () => {
  it('files one approved high bug per repeated cause, and not twice while it is open', async () => {
    quiet();
    const env = testEnv();
    await seed(env, 3);
    const first = await sweepSessionLogs(env, now);
    expect(first.filed).toHaveLength(1);
    const req = await env.DB.prepare("SELECT project_id, type, priority, status, origin, origin_key, title, description, expected_behavior FROM requests WHERE origin = 'session-log'").first<Record<string, string>>();
    expect(req).toMatchObject({
      project_id: 'request-tracking', type: 'bug', priority: 'high', status: 'approved', origin: 'session-log',
      origin_key: 'session-log:auto_mode_block:Undermining Oversight', title: 'Phiên cloud lỗi lặp lại: auto_mode_block Undermining Oversight',
    });
    expect(req?.description).toContain('account-2 (2), account-1 (1)');
    expect(req?.description).toContain('curl -X POST hub');
    expect(req?.expected_behavior).toContain('24 giờ');
    expect(req?.description).toContain('Tiêu chí nghiệm thu');
    const second = await sweepSessionLogs(env, now + 60_000);
    expect(second.filed).toEqual([]);
    expect(second.open).toHaveLength(1);
  });

  it('a cause under the threshold (setting session_log_rt_threshold) files nothing', async () => {
    quiet();
    const env = testEnv();
    await seed(env, 3);
    await setSetting(env, THRESHOLD_SETTING, '5', new Date(now).toISOString());
    expect((await sweepSessionLogs(env, now)).filed).toEqual([]);
    await setSetting(env, THRESHOLD_SETTING, 'junk', new Date(now).toISOString());
    expect((await sweepSessionLogs(env, now)).filed).toHaveLength(1);
  });

  it('a burst of signals inside one session digest counts once (RT-1307)', async () => {
    quiet();
    const env = testEnv();
    await seed(env, 0);
    await recordSessionLog(env, 'account-1', { outcome: 'denied', signals: Array.from({ length: 7 }, () => denial) }, now - 60_000);
    expect((await sweepSessionLogs(env, now)).filed).toEqual([]);
  });

  it('runs once per Vietnam day', async () => {
    quiet();
    const env = testEnv();
    await seed(env, 3);
    expect((await runSessionLogSweep(env, now))?.filed).toHaveLength(1);
    expect(await runSessionLogSweep(env, now + 3_600_000)).toBeNull();
  });
});
