import { invalid } from '../env';
import { requestCode } from '../shared';
import { STALL_MINUTES } from './cloudBrief';
import { UNBLOCK_ACTOR, eventStmt, type Ctx } from './context';
import { notify } from './notify';

/**
 * Parallel cloud sessions in one project (RT-0354). Up to SESSIONS_PER_PROJECT sessions may work a project at once, but
 * only on requests that do not touch the same files: before its first edit a session declares the paths it will
 * change. Paths overlap when one equals or contains the other. When they overlap a live sibling's (a request of the same
 * project still in progress whose pass reported in the last STALL_MINUTES), the later declaration yields: its request
 * waits on the hub with the sibling as blocker, loses its claim and pass, and becomes due again once the sibling is
 * delivered or cancelled. Both sides write first and compare after, so two sessions declaring at once never both go on.
 */

export const CONFLICT_PREFIX = '[chờ phiên song song]';
/** Files every request touches and merges resolve trivially; they never count as a conflict. */
const SHARED = new Set(['CHANGELOG.md']);
/**
 * Append-mostly trees (RT-0393): two requests both add their own file here, so a shared prefix is not a real conflict.
 * A declaration of the whole tree ("docs", "tests/Shop.Tests") used to park every sibling that touched any document or
 * test; inside these the comparison drops to the exact file, which is where a merge conflict can actually happen.
 */
const APPEND_TREES = ['docs', 'CHANGELOG.md', 'test', 'tests', 'migrations'];
const MAX_PATHS = 60;
/**
 * A scheduled resume further out than this is a parked request (observation after merge, a day-long wait), not one a
 * session is about to work: the dispatcher's own "working on cloud" marker resumes within about two hours.
 */
export const PARK_AFTER_MS = 3 * 3600_000;

/**
 * True when a request has stepped aside for long (RT-0503): it waits on a person or on the hub, or is scheduled to resume
 * more than PARK_AFTER_MS from now. A parked request holds no files, so a sibling that yielded to it goes on.
 */
export function isParked(waitingOn: string | null | undefined, waitingUntil: string | null | undefined, now: number): boolean {
  if (waitingOn === 'owner' || waitingOn === 'partner' || waitingOn === 'hub') return true;
  if (waitingOn !== 'scheduled') return false;
  const until = Date.parse(waitingUntil ?? '');
  return !Number.isNaN(until) && until - now > PARK_AFTER_MS;
}

/**
 * Statements that free what a parking request held (RT-0503): its declared paths, and every sibling that yielded to it
 * on a file conflict becomes due now. Capability waits on it (no CONFLICT_PREFIX) keep waiting for its hand-over.
 */
export function releaseScopeStmts(ctx: Ctx, requestId: number, at: string): D1PreparedStatement[] {
  const db = ctx.env.DB;
  const due = `status = 'in_progress' AND waiting_on = 'hub' AND waiting_blocked_by = ? AND waiting_note LIKE ?`;
  const like = `${CONFLICT_PREFIX}%`;
  const detail = `${requestCode(requestId)} tạm dừng dài, không giữ tệp nữa: làm tiếp ngay`;
  return [
    db.prepare('DELETE FROM work_scopes WHERE request_id = ?').bind(requestId),
    db.prepare(`INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) SELECT id, ?, ?, 'answered', ?, ? FROM requests WHERE ${due}`)
      .bind(UNBLOCK_ACTOR.name, UNBLOCK_ACTOR.kind, detail, at, requestId, like),
    db.prepare(`UPDATE requests SET waiting_on = 'scheduled', waiting_note = ?, waiting_until = ?, waiting_options = '', waiting_blocked_by = NULL, updated_at = ? WHERE ${due}`)
      .bind(`${detail}.`, at, at, requestId, like),
  ];
}

/** True for a path inside an append-mostly tree: there, only the very same file counts as an overlap. */
const inAppendTree = (path: string): boolean => APPEND_TREES.some((tree) => path === tree || path.startsWith(`${tree}/`)
  || path.includes(`/${tree}/`) || path.endsWith(`/${tree}`));

export interface ScopeResult {
  conflict: boolean;
  with?: string;
  overlap?: string[];
  siblings: Array<{ code: string; paths: string[] }>;
}

export function normalizePaths(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PATHS) throw invalid(`paths: 1 to ${MAX_PATHS} repo-relative paths.`);
  const clean = raw.map((item) => {
    const path = String(item ?? '').trim().replace(/^\.\//, '').replace(/(\/\*\*?)+$/, '').replace(/\/+$/, '');
    if (!path || path.length > 200 || path.startsWith('/') || path.split('/').includes('..') || /[*?\\]/.test(path)) {
      throw invalid(`Path ${String(item)} must be a repo-relative file or folder (no wildcards inside, no "..").`);
    }
    return path;
  });
  return [...new Set(clean)];
}

const contains = (a: string, b: string): boolean => a === b || b.startsWith(`${a}/`);
export function overlapOf(mine: string[], theirs: string[]): string[] {
  const hits = new Set<string>();
  for (const a of mine) {
    if (SHARED.has(a)) continue;
    for (const b of theirs) {
      if (SHARED.has(b)) continue;
      // Inside an append-mostly tree only the identical file conflicts; elsewhere containment still does.
      const hit = inAppendTree(a) || inAppendTree(b) ? a === b : contains(a, b) || contains(b, a);
      if (hit) hits.add(a.length <= b.length ? a : b);
    }
  }
  return [...hits];
}

interface Sibling { request_id: number; paths: string; declared_at: string }

export async function declareScope(ctx: Ctx, requestId: number, rawPaths: unknown, now = Date.now()): Promise<ScopeResult> {
  const paths = normalizePaths(rawPaths);
  const db = ctx.env.DB;
  const own = await db.prepare('SELECT project_id FROM requests WHERE id = ?').bind(requestId).first<{ project_id: string }>();
  if (!own) throw invalid('Unknown request.');
  const at = new Date(now).toISOString();
  await db.prepare(
    `INSERT INTO work_scopes (request_id, project_id, paths, declared_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(request_id) DO UPDATE SET paths = excluded.paths, declared_at = excluded.declared_at`,
  ).bind(requestId, own.project_id, JSON.stringify(paths), at).run();
  const mine = await db.prepare('SELECT declared_at FROM work_scopes WHERE request_id = ?').bind(requestId).first<{ declared_at: string }>();
  const { results } = await db.prepare(
    `SELECT ws.request_id, ws.paths, ws.declared_at FROM work_scopes ws
       JOIN requests r ON r.id = ws.request_id
       JOIN cloud_passes cp ON cp.request_id = ws.request_id
      WHERE ws.project_id = ? AND ws.request_id <> ? AND r.status = 'in_progress' AND r.waiting_on IN ('', 'scheduled')
        AND cp.revoked = 0 AND COALESCE(cp.last_seen_at, cp.created_at) >= ?
      ORDER BY ws.declared_at, ws.request_id`,
  ).bind(own.project_id, requestId, new Date(now - STALL_MINUTES * 60_000).toISOString()).all<Sibling>();
  const siblings = results.map((s) => ({ ...s, list: JSON.parse(s.paths) as string[] }));
  const earlier = (s: Sibling): boolean => s.declared_at < mine!.declared_at || (s.declared_at === mine!.declared_at && s.request_id < requestId);
  const blocker = siblings.find((s) => earlier(s) && overlapOf(paths, s.list).length > 0);
  const view = siblings.map((s) => ({ code: requestCode(s.request_id), paths: s.list }));
  if (!blocker) return { conflict: false, siblings: view };

  const overlap = overlapOf(paths, blocker.list);
  const code = requestCode(blocker.request_id);
  const note = `${CONFLICT_PREFIX} Cùng sửa ${overlap.slice(0, 5).join(', ')} với ${code} đang làm; tự làm tiếp khi ${code} bàn giao.`.slice(0, 2000);
  await db.batch([
    db.prepare(
      `UPDATE requests SET waiting_on = 'hub', waiting_note = ?, waiting_until = '', waiting_options = '', waiting_blocked_by = ?,
         claimed_by = '', claim_until = '', claim_account = '', updated_at = ? WHERE id = ?`,
    ).bind(note, blocker.request_id, at, requestId),
    db.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(requestId),
    db.prepare('DELETE FROM work_scopes WHERE request_id = ?').bind(requestId),
    eventStmt(ctx, requestId, 'waiting', note, at),
  ]);
  notify(ctx, requestId, `${ctx.actor.name}: nhường ${code}`, note, { callOwner: false, level: 'routine' });
  return { conflict: true, with: code, overlap, siblings: view };
}
