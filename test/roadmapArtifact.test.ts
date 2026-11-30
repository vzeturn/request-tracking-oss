import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { ackRoadmapDoc, artifactState, fireRoadmapSync, FIRE_GAP_MS, GRACE_MS, roadmapDoc } from '../src/services/roadmapArtifact';
import { handleRoadmapSync } from '../src/routes/roadmapSync';
import { testEnv } from './d1';

type Raw = { exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const T0 = Date.parse('2026-11-21T10:00:00Z');
const MIN = 60_000;

function env(extra: Partial<Env> = {}): Env {
  const e = testEnv({
    ROADMAP_FIRE_URL: 'https://api.example/fire', ROADMAP_FIRE_TOKEN: 'fire-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-1',
    ROADMAP_ARTIFACT_URL: 'https://artifact.example/roadmap', ...extra,
  });
  raw(e).exec(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/Projects/request-tracking', NULL, 1, 2, '2026-11-01T00:00:00.000Z')`);
  return e;
}
function addRequest(e: Env, id: number, status: string): void {
  raw(e).exec(`INSERT INTO requests (id, project_id, type, title, priority, description, status, waiting_on, requester_email, requester_name, created_at, updated_at)
    VALUES (${id}, 'request-tracking', 'feature', 'Việc ${id}', 'normal', 'Mô tả việc số ${id} đủ dài để hợp lệ.', '${status}', '', 'x', 'x', '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z')`);
}
function fetcher(status = 200): { fetch: typeof fetch; calls: Array<{ url: string; auth: string }> } {
  const calls: Array<{ url: string; auth: string }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: String((init.headers as Record<string, string>).Authorization) });
    return new Response(status === 200 ? '{}' : 'limit', { status });
  }) as unknown as typeof fetch;
  return { fetch: fn, calls };
}

describe('roadmap artifact without the iMac (RT-0567)', () => {
  it('hands out the document with its writer and time, unchanged once acknowledged', async () => {
    const e = env();
    const first = await roadmapDoc(e, 'cloud', T0);
    expect(first.changed).toBe(true);
    expect(first.doc).toMatchObject({ source: 'cloud', updated_at: '2026-11-21T10:00:00Z', hub_url: 'https://rt.test/roadmap' });
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
    await ackRoadmapDoc(e, { digest: first.digest, ok: true, by: 'cloud' }, T0);
    expect((await roadmapDoc(e, 'imac', T0 + MIN)).changed).toBe(false);
    addRequest(e, 900, 'in_progress'); // a new open hub request shows up outside the roadmap
    expect((await roadmapDoc(e, 'imac', T0 + 2 * MIN)).changed).toBe(true);
  });

  it('a failed write keeps the artifact stale and records the error', async () => {
    const e = env();
    const { digest } = await roadmapDoc(e, 'imac', T0);
    await ackRoadmapDoc(e, { digest, ok: false, by: 'imac', error: 'not_granted' }, T0);
    expect((await artifactState(e)).last_error).toBe('imac: not_granted');
    expect((await roadmapDoc(e, 'imac', T0)).changed).toBe(true);
    await expect(ackRoadmapDoc(e, { digest: 'x', ok: true, by: 'imac' }, T0)).rejects.toThrow();
  });

  it('wakes the cloud routine after the grace, at most once per gap, never once written', async () => {
    const e = env();
    const f = fetcher();
    expect(await fireRoadmapSync(e, T0, f.fetch)).toBe('grace');
    expect(await fireRoadmapSync(e, T0 + GRACE_MS - MIN, f.fetch)).toBe('grace');
    expect(await fireRoadmapSync(e, T0 + GRACE_MS, f.fetch)).toBe('fired');
    expect(f.calls).toEqual([{ url: 'https://api.example/fire', auth: 'Bearer fire-secret' }]);
    expect(await fireRoadmapSync(e, T0 + GRACE_MS + FIRE_GAP_MS - MIN, f.fetch)).toBe('gap');
    const { digest } = await roadmapDoc(e, 'cloud', T0 + GRACE_MS + 5 * MIN);
    await ackRoadmapDoc(e, { digest, ok: true, by: 'cloud' }, T0 + GRACE_MS + 5 * MIN);
    expect(await fireRoadmapSync(e, T0 + GRACE_MS + FIRE_GAP_MS, f.fetch)).toBe('unchanged');
    expect(f.calls).toHaveLength(1);
  });

  it('a later change does not restart the grace, so a busy roadmap still gets written', async () => {
    const e = env();
    const f = fetcher();
    expect(await fireRoadmapSync(e, T0, f.fetch)).toBe('grace');
    addRequest(e, 901, 'approved');
    expect(await fireRoadmapSync(e, T0 + GRACE_MS, f.fetch)).toBe('fired');
  });

  it('a refused wake is logged and kept, never thrown; off without the trigger', async () => {
    const e = env();
    const f = fetcher(429);
    await fireRoadmapSync(e, T0, f.fetch);
    expect(await fireRoadmapSync(e, T0 + GRACE_MS, f.fetch)).toBe('failed');
    expect((await artifactState(e)).last_error).toBe('wake HTTP 429: limit');
    const broken = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
    expect(await fireRoadmapSync(e, T0 + GRACE_MS + FIRE_GAP_MS, broken)).toBe('failed');
    expect((await artifactState(e)).last_error).toContain('network down');
    expect(await fireRoadmapSync(env({ ROADMAP_FIRE_TOKEN: undefined }), T0, f.fetch)).toBe('off');
    expect(await fireRoadmapSync(env({ ROADMAP_ARTIFACT_URL: '' }), T0, f.fetch)).toBe('off');
  });

  it('serves the cloud writer behind a dispatch token', async () => {
    const e = env();
    const get = (token: string) => handleRoadmapSync(e, new Request('https://rt/cloud/roadmap', { headers: { Authorization: `Bearer ${token}` } }), false);
    expect((await get('wrong')).status).toBe(401);
    const res = await get('dispatch-1');
    const body = await res.json() as { changed: boolean; digest: string; doc: { source: string } };
    expect(body).toMatchObject({ changed: true, doc: { source: 'cloud' } });
    const ack = await handleRoadmapSync(e, new Request('https://rt/cloud/roadmap/ack', {
      method: 'POST', headers: { Authorization: 'Bearer dispatch-1' }, body: JSON.stringify({ digest: body.digest, ok: true }),
    }), true);
    expect(ack.status).toBe(200);
    expect(await artifactState(e)).toMatchObject({ pushed_digest: body.digest, pushed_by: 'cloud' });
  });

  it('accepts the narrow roadmap sync token', async () => {
    const e = env({ ROADMAP_SYNC_TOKEN: 'sync-1' });
    const get = (token: string) => handleRoadmapSync(e, new Request('https://rt/cloud/roadmap', { headers: { Authorization: `Bearer ${token}` } }), false);
    expect((await get('sync-1')).status).toBe(200);
    expect((await get('sync-2')).status).toBe(401);
  });
});
