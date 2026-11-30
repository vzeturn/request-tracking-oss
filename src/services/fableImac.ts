import type { Env } from '../env';
import { IMAC_MACHINE } from './fleet';
import type { ImacState } from './imacPreference';
import { fableRouteIds } from './workRouting';

/**
 * RT-1301 (owner 2026-11-26): Fable runs on the iMac only. While the iMac is online, open work whose route must use
 * Fable (critical, or frontier by rule) is marked "bắt buộc iMac" with imac_pref = 5, so the cloud never takes it and
 * the watcher opens a Fable session for it. The mark comes off when the iMac signs off or goes silent, when the route
 * no longer needs Fable (setting off, a new pre-review), or when the iMac does not have the project: the cloud then
 * works it on its own route (Opus). A mark the owner took off by hand (imac_pref = 2) is never put back.
 */
export const FABLE_IMAC_PREF = 5;
const ACTOR = 'AI hub';
const MARKED = 'Việc critical bắt buộc dùng Fable, Fable chỉ chạy trên iMac: hub giao iMac, cloud không nhận (RT-1301)';
const RELEASED = 'Không còn giao iMac chạy Fable (iMac tắt/im lặng, route không còn cần Fable hoặc iMac không có dự án): cloud làm theo route thường (RT-1301)';

export interface FableSync { marked: number[]; released: number[] }

interface OpenRow { id: number; project_id: string }

async function imacProjects(env: Env): Promise<Set<string>> {
  const row = await env.DB.prepare('SELECT projects FROM machines WHERE id = ?').bind(IMAC_MACHINE).first<{ projects: string }>();
  try {
    const list = JSON.parse(row?.projects || '[]') as unknown;
    return new Set(Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : []);
  } catch (error) {
    console.error(JSON.stringify({ event: 'fable_imac_projects_unreadable', error: String(error) }));
    return new Set();
  }
}

async function record(env: Env, ids: number[], kind: string, detail: string, at: string): Promise<void> {
  if (ids.length === 0) return;
  await env.DB.batch(ids.map((id) => env.DB.prepare(
    "INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', ?, ?, ?)",
  ).bind(id, ACTOR, kind, detail, at)));
  console.log(JSON.stringify({ event: `fable_${kind}`, ids }));
}

/** One pass, part of syncImacPreference: gives Fable work to the online iMac and gives back what it can no longer take. */
export async function syncFableWork(env: Env, now: number, state: ImacState): Promise<FableSync> {
  const at = new Date(now).toISOString();
  const { results: held } = await env.DB.prepare(
    `SELECT r.id, r.project_id FROM requests r
      WHERE r.status IN ('approved', 'in_progress') AND r.requires_imac = 1 AND r.imac_pref = ?1
        AND NOT (r.claimed_by = ?2 AND r.claim_until > ?3)
      LIMIT 200`,
  ).bind(FABLE_IMAC_PREF, IMAC_MACHINE, at).all<OpenRow>();
  if (state === 'unknown') return { marked: [], released: [] }; // quiet for a moment: neither give nor take back
  const online = state === 'online';
  const onImac = online ? await imacProjects(env) : new Set<string>();

  const stillFable = new Set(online ? await fableRouteIds(env, held.map((r) => r.id), now) : []);
  const released: number[] = [];
  for (const row of held) {
    if (stillFable.has(row.id) && onImac.has(row.project_id)) continue;
    const done = await env.DB.prepare('UPDATE requests SET requires_imac = 0, imac_pref = 0, updated_at = ?2 WHERE id = ?1 AND requires_imac = 1 AND imac_pref = ?3')
      .bind(row.id, at, FABLE_IMAC_PREF).run();
    if (done.meta.changes) released.push(row.id);
  }
  await record(env, released, 'imac_mark_removed', RELEASED, at);
  if (!online || onImac.size === 0) return { marked: [], released };

  // Both Fable routes (critical, frontier) need a pre-review that read the work as hard: only those are routed here.
  const { results: open } = await env.DB.prepare(
    `SELECT r.id, r.project_id FROM requests r JOIN projects p ON p.id = r.project_id
      WHERE r.status IN ('approved', 'in_progress') AND r.requires_imac = 0 AND r.imac_pref = 0 AND p.active = 1
        AND (r.claimed_by = '' OR r.claim_until <= ?1)
        AND EXISTS (SELECT 1 FROM triage t WHERE t.request_id = r.id AND t.state = 'ok' AND t.tier = 'hard')
      ORDER BY r.id DESC LIMIT 200`,
  ).bind(at).all<OpenRow>();
  const candidates = open.filter((r) => onImac.has(r.project_id) && !released.includes(r.id));
  const marked: number[] = [];
  for (const id of await fableRouteIds(env, candidates.map((r) => r.id), now)) {
    const done = await env.DB.prepare('UPDATE requests SET requires_imac = 1, imac_pref = ?2, updated_at = ?3 WHERE id = ?1 AND requires_imac = 0 AND imac_pref = 0')
      .bind(id, FABLE_IMAC_PREF, at).run();
    if (done.meta.changes) marked.push(id);
  }
  await record(env, marked, 'imac_needed', MARKED, at);
  return { marked, released };
}
