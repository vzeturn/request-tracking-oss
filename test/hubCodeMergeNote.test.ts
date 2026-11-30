import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { mergeLine, runHubCode } from '../src/services/hubCode';
import { shipOnMerged } from '../src/services/hubShip';
import { mergeShaOf } from '../src/services/hubShipPlan';
import { fakeClient, raw } from './acceptKit';
import { FULL, docsRequest, fakeRelay, fakeRunner, job, notes, runnerEnv, step, tuningOf } from './hubCodeKit';

// RT-1621 review: the merge note says who deploys. When the hub queued its own ship, sessions must not deploy in
// parallel; when queueing failed, the note says so (hub_ship_queue_failed) and sends the deploy to a session.

const SHA = 'c'.repeat(40);
const CODE = { 'src/app.ts': 'export const total = (a: number) => a;\n', 'test/app.test.ts': 'x\n' };
const WORK = [
  step({ action: 'read', paths: ['src/app.ts'] }),
  step({ action: 'edit', edits: [{ path: 'src/app.ts', old: 'a;', new: 'a + 1;' }] }),
  step({ action: 'run', cmd: 'pnpm vitest run test/app.test.ts' }),
  step({ action: 'finish', summary: 'fix total' }),
];

async function mergedNote(env: Env, onMerged: Parameters<typeof runHubCode>[3]['onMerged']): Promise<{ id: number; text: string; merges: number[] }> {
  const id = await docsRequest(env, 'medium');
  const relay = fakeRelay();
  expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client: fakeClient(WORK).client, runner: fakeRunner(CODE).runner, relay: relay.relay, onMerged })).toEqual(['done']);
  return { id, text: notes(env, id).join('\n'), merges: relay.merges };
}

describe('merge note (RT-1621 review)', () => {
  it('says the hub deploys and delivers when the hook queued a ship, or will after the last slice', () => {
    for (const state of ['queued', 'deploying', 'verifying', 'delivered']) {
      expect(mergeLine(SHA, state)).toContain('Hub sẽ tự triển khai và bàn giao');
      expect(mergeLine(SHA, state)).not.toContain('Hub không triển khai');
    }
    expect(mergeLine(SHA, 'later')).toContain('Hub sẽ tự triển khai và bàn giao sau khi merge phần cuối');
    expect(mergeLine(SHA, 'failed')).toContain('hub_ship_queue_failed');
    expect(mergeLine(SHA, 'skipped')).toContain('phiên dự án triển khai');
    expect(mergeLine(SHA, null)).toContain('Hub không triển khai: phiên dự án triển khai');
    for (const state of ['queued', 'later', 'failed', 'skipped', null]) expect(mergeShaOf(mergeLine(SHA, state))).toBe(SHA.slice(0, 9));
  });

  it('writes the hub-ships wording from the hook answer', async () => {
    const env = runnerEnv();
    const { id, text } = await mergedNote(env, async () => 'queued');
    expect(text).toContain(`PR đã merge bằng merge commit ${SHA.slice(0, 9)}. Hub sẽ tự triển khai và bàn giao`);
    expect(job(env, id)).toMatchObject({ state: 'done' });
  });

  it('a hook that fails leaves the merge, logs hub_ship_queue_failed and tells sessions to deploy', async () => {
    const env = runnerEnv();
    raw(env).exec(`INSERT INTO settings (key, value, updated_at) VALUES ('hub_code_ship', 'on', 'x'), ('hub_ship_projects', '${JSON.stringify({ 'pad-order': { deploy: 'pnpm run deploy', version_url: 'https://pda.test/health/version', secrets: [], pages: [], timeout_s: 900 } })}', 'x')`);
    raw(env).exec("CREATE TRIGGER ship_insert_fails BEFORE INSERT ON hub_ship_jobs BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { id, text, merges } = await mergedNote(env, shipOnMerged);
      expect(merges).toEqual([7]);
      expect(job(env, id)).toMatchObject({ state: 'done' });
      expect(text).toContain('Hub không xếp được lượt tự triển khai');
      expect(text).toContain('hub_ship_queue_failed');
      expect(errors.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/"event":"hub_ship_queue_failed"/);
    } finally {
      errors.mockRestore();
    }
  });
});
