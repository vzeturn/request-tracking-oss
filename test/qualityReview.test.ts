import { describe, expect, it } from 'vitest';
import { CURSOR_KEY, PAUSED_KEY, REVIEW_EVERY, REVIEW_PROJECT, TITLE_PREFIX, runQualityReview } from '../src/services/qualityReview';
import { createRequest } from '../src/services/requests';
import { getSetting, setSetting } from '../src/services/settings';
import { FEATURE, ctxOf, PARTNER, testEnv } from './d1';

/** RT-0885: one approved review request per REVIEW_EVERY accepted requests; never twice, pausable. */

const NOW = Date.parse('2026-11-23T10:00:00Z');
const AT = new Date(NOW).toISOString();

async function setup() {
  const env = testEnv();
  await env.DB.prepare(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES (?, 'Request Tracking', 'sr', '', '~/Projects/request-tracking', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`).bind(REVIEW_PROJECT).run();
  await runQualityReview(env, NOW); // baseline: cursor at the current end of history
  const accept = async (n: number) => {
    for (let i = 0; i < n; i += 1) {
      const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `${FEATURE.title} ${Math.random()}` });
      await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'x', 'owner', 'action:accept', '', ?)").bind(made.id, AT).run();
    }
  };
  const reviews = async () => (await env.DB.prepare('SELECT id, status, origin, description FROM requests WHERE title LIKE ?').bind(`${TITLE_PREFIX}%`).all<{ id: number; status: string; origin: string; description: string }>()).results;
  return { env, accept, reviews };
}

describe('quality review cron', () => {
  it('does nothing under the autonomy pause', async () => {
    const { env, accept, reviews } = await setup();
    await accept(REVIEW_EVERY);
    await setSetting(env, 'autonomy_pause', JSON.stringify({ paused: true, reason: 'test', by: 't', at: AT }), AT);
    expect(await runQualityReview(env, NOW)).toMatchObject({ skipped: 'paused' });
    expect(await reviews()).toHaveLength(0);
  });

  it('counts from now on the first run and files nothing below the threshold', async () => {
    const { env, accept, reviews } = await setup();
    await accept(REVIEW_EVERY - 1);
    expect(await runQualityReview(env, NOW)).toMatchObject({ skipped: 'not_enough', waiting: REVIEW_EVERY - 1 });
    expect(await reviews()).toHaveLength(0);
  });

  it('opens one approved review with the evidence list at 20, and not again', async () => {
    const { env, accept, reviews } = await setup();
    await accept(REVIEW_EVERY + 3);
    const run = await runQualityReview(env, NOW);
    expect(run.filed).not.toBeNull();
    const [review] = await reviews();
    expect(review.status).not.toBe('submitted');
    expect(review.description.match(/^### /gm)).toHaveLength(REVIEW_EVERY);
    expect(review.description).toContain('Số lần mở lại: 0');
    // 3 left after the cursor moved: nothing more, and a second run is a no-op.
    expect(await runQualityReview(env, NOW)).toMatchObject({ skipped: 'not_enough', waiting: 3 });
    expect(await reviews()).toHaveLength(1);
  });

  it('files no second review while the first is still open', async () => {
    const { env, accept, reviews } = await setup();
    await accept(REVIEW_EVERY * 2);
    await runQualityReview(env, NOW);
    expect(await runQualityReview(env, NOW)).toMatchObject({ skipped: 'review_open' });
    expect(await reviews()).toHaveLength(1);
  });

  it('does nothing while paused', async () => {
    const { env, accept, reviews } = await setup();
    await accept(REVIEW_EVERY);
    await setSetting(env, PAUSED_KEY, '1', AT);
    expect(await runQualityReview(env, NOW)).toMatchObject({ skipped: 'paused' });
    expect(await reviews()).toHaveLength(0);
    expect(Number(await getSetting(env, CURSOR_KEY))).toBeGreaterThanOrEqual(0);
  });
});
