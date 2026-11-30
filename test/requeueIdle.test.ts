import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { runRequeueIdle } from '../src/services/requeueIdle';
import { testEnv } from './d1';

const NOW = Date.parse('2026-11-27T12:00:00.000Z');

describe('requeue idle in-progress work', () => {
  it('moves only unclaimed, unwaited, long-idle requests back to approved', async () => {
    const env = testEnv();
    const raw = (env.DB as unknown as { raw: DatabaseSync }).raw;
    raw.exec(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
      VALUES ('p', 'P', 'sr', '', '~/p', NULL, 1, 1, '2026-11-01T00:00:00.000Z')`);
    const ins = (title: string, waiting: string, claimed: string, until: string, updated: string): void => raw.exec(
      `INSERT INTO requests (project_id, type, title, description, status, priority, waiting_on, claimed_by, claim_until, requester_name, requester_email, created_at, updated_at)
       VALUES ('p', 'feature', '${title}', 'd', 'in_progress', 'normal', '${waiting}', '${claimed}', '${until}', 'x', 'x@x', '2026-11-01T00:00:00.000Z', '${updated}')`);
    ins('idle', '', '', '', '2026-11-27T09:00:00.000Z');
    ins('fresh', '', '', '', '2026-11-27T11:50:00.000Z');
    ins('waiting', 'owner', '', '', '2026-11-27T09:00:00.000Z');
    ins('claimed', '', 'cloud', '2026-11-27T13:00:00.000Z', '2026-11-27T09:00:00.000Z');
    expect(await runRequeueIdle(env, NOW)).toBe(1);
    const rows = await env.DB.prepare('SELECT title, status FROM requests ORDER BY id').all<{ title: string; status: string }>();
    expect(rows.results.map((r: { status: string }) => r.status)).toEqual(['approved', 'in_progress', 'in_progress', 'in_progress']);
  });
});
