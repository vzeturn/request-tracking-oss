import type { Env } from '../env';

/**
 * Owner 2026-11-29 (ADR 0169): the projects only the iMac works (default request-tracking, the hub itself). Their open
 * requests are marked "bắt buộc iMac" with imac_pref = 6, so the cloud dispatch and the hub code lane never take them
 * and the iMac watcher does. Unlike the Fable mark (imac_pref = 5) the mark stays when the iMac goes quiet: the owner
 * chose the iMac for these projects, not a model. A request the cloud holds right now keeps its session until the claim
 * ends, so no work in motion is cut; a mark the owner took off by hand (imac_pref = 2) is never put back.
 */
export const IMAC_ONLY_PREF = 6;
const ACTOR = 'AI hub';
const MARKED = 'Dự án này chỉ iMac làm (quy tắc điều phối của chủ, ADR 0169): bắt buộc iMac, cloud và hub không nhận';

/** One pass: marks the open, unmarked requests of the iMac-only projects. Returns the ids marked. */
export async function markImacOnlyProjects(env: Env, at: string, projects: string[]): Promise<number[]> {
  if (projects.length === 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT r.id FROM requests r
      WHERE r.status IN ('approved', 'in_progress') AND r.requires_imac = 0 AND r.imac_pref <> 2
        AND r.project_id IN (SELECT value FROM json_each(?1))
        AND NOT (r.claimed_by NOT IN ('') AND r.claim_until > ?2)
      LIMIT 200`,
  ).bind(JSON.stringify(projects), at).all<{ id: number }>();
  const marked: number[] = [];
  for (const { id } of results) {
    const done = await env.DB.prepare(
      'UPDATE requests SET requires_imac = 1, imac_pref = ?2, updated_at = ?3 WHERE id = ?1 AND requires_imac = 0 AND imac_pref <> 2',
    ).bind(id, IMAC_ONLY_PREF, at).run();
    if (!done.meta.changes) continue;
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', 'imac_only_marked', ?, ?)")
      .bind(id, ACTOR, MARKED, at).run();
    marked.push(id);
  }
  if (marked.length) console.log(JSON.stringify({ event: 'imac_only_marked', ids: marked }));
  return marked;
}
