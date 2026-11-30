import type { Env } from '../env';
import { requestCode } from '../shared';
import { BUSY_WHERE, DISPATCH_NOTE } from './cloudDispatch';
import { STALL_MINUTES } from './cloudBrief';
import { liveWaiters } from './cloudWaiters';
import { getSetting, setSetting } from './settings';

/**
 * RT-1250: which cloud sessions hold the seats when the dispatcher skips overdue work with `no_free_session`. The rows are the
 * ones the dispatcher itself counts as busy (BUSY_WHERE), so the log lists exactly what fills the seats: per session (a lead
 * session's batch counts once) its requests, when it started, when it was last heard from and what it has cost so far.
 * Recording only reads and logs; it never changes who gets work.
 */
export const HOLDERS_KEY = 'dispatch_holders';

export interface SessionHolder {
  /** Pass session id (or `batch:<n>` / `waiter:<project>` when none is known). */
  id: string;
  kind: 'working' | 'waiting';
  requests: string[];
  projects: string[];
  started_at: string;
  last_seen_at: string;
  /** Measured AI cost of the session so far (list price, USD); null when no usage was pushed for it. */
  cost_usd: number | null;
}
export interface HoldersSnapshot {
  at: string; max: number; live: number; holders: SessionHolder[];
  /** RT-1648: the caps of the accounts the round could wake, and the accounts left out by reason (absent in older snapshots). */
  eligible?: number;
  excluded?: Record<string, string[]>;
}

interface PassRow { session: string; request_id: number; project_id: string; created_at: string; seen: string; batch: number | null }

/** The sessions counted as busy now (working a request, or waiting for work), oldest start first. */
export async function sessionHolders(env: Env, now: number): Promise<SessionHolder[]> {
  const stalled = new Date(now - STALL_MINUTES * 60_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT cp.session, br.id AS request_id, br.project_id, cp.created_at, COALESCE(cp.last_seen_at, cp.created_at) AS seen, bi.batch_id AS batch
       FROM cloud_passes cp JOIN requests br ON br.id = cp.request_id
       LEFT JOIN batch_items bi ON bi.request_id = br.id AND bi.active = 1
       ${BUSY_WHERE}
       ORDER BY cp.created_at, br.id`,
  ).bind(stalled, new Date(now).toISOString(), null, null, null, `${DISPATCH_NOTE}%`).all<PassRow>();
  const groups = new Map<string, SessionHolder>();
  for (const row of results) {
    const key = row.batch !== null ? `batch:${row.batch}` : `request:${row.request_id}`;
    const holder = groups.get(key) ?? {
      id: row.session || key, kind: 'working' as const, requests: [], projects: [], started_at: row.created_at, last_seen_at: row.seen, cost_usd: null,
    };
    holder.requests.push(requestCode(row.request_id));
    if (!holder.projects.includes(row.project_id)) holder.projects.push(row.project_id);
    if (row.created_at < holder.started_at) holder.started_at = row.created_at;
    if (row.seen > holder.last_seen_at) holder.last_seen_at = row.seen;
    if (holder.id === key && row.session) holder.id = row.session;
    groups.set(key, holder);
  }
  const holders = [...groups.values()];
  await addCosts(env, holders);
  for (const waiter of await liveWaiters(env, now)) {
    holders.push({ id: `waiter:${waiter.project_id}`, kind: 'waiting', requests: [], projects: [waiter.project_id], started_at: '', last_seen_at: '', cost_usd: null });
  }
  return holders;
}

async function addCosts(env: Env, holders: SessionHolder[]): Promise<void> {
  const ids = holders.map((h) => h.id).filter((id) => !id.startsWith('batch:') && !id.startsWith('request:'));
  if (ids.length === 0) return;
  const { results } = await env.DB.prepare(
    `SELECT session_id, SUM(list_cost_usd) AS usd FROM ai_session_usage WHERE session_id IN (SELECT value FROM json_each(?)) GROUP BY session_id`,
  ).bind(JSON.stringify(ids)).all<{ session_id: string; usd: number }>();
  const cost = new Map(results.map((row) => [row.session_id, Math.round(row.usd * 100) / 100]));
  for (const holder of holders) holder.cost_usd = cost.get(holder.id) ?? null;
}

/** One line per holder for a log or a finding: id, requests, start, last call, cost. */
export function holderLine(holder: SessionHolder): string {
  if (holder.kind === 'waiting') return `${holder.id} (chờ việc)`;
  const cost = holder.cost_usd === null ? 'chưa có chi phí' : `$${holder.cost_usd}`;
  return `${holder.id.slice(0, 8)} giữ ${holder.requests.join('+')} từ ${holder.started_at}, hoạt động cuối ${holder.last_seen_at}, ${cost}`;
}

export function holdersText(snapshot: HoldersSnapshot | null): string {
  if (!snapshot) return '';
  const list = snapshot.holders.length === 0 ? 'không phiên nào (số đếm có thể sai)' : snapshot.holders.map(holderLine).join('; ');
  const out = Object.entries(snapshot.excluded ?? {}).map(([why, names]) => `${why}: ${names.join(', ')}`).join('; ');
  const eligible = snapshot.eligible === undefined ? '' : ` (đủ điều kiện ${snapshot.eligible}${out ? `; bị loại: ${out}` : ''})`;
  return `Phiên cloud tối đa ${snapshot.max}${eligible}, đang tính ${snapshot.live} (lúc ${snapshot.at}): ${list}.`;
}

/**
 * Notes who holds the seats when a round left overdue work with `no_free_session` / `no_room`: a `dispatch_no_free_session`
 * log line and the snapshot the health job puts into its "due and untaken" finding.
 */
export async function recordHolders(
  env: Env, now: number, max: number, live: number, scope: Pick<HoldersSnapshot, 'eligible' | 'excluded'> = {},
): Promise<HoldersSnapshot> {
  const at = new Date(now).toISOString();
  const snapshot: HoldersSnapshot = { at, max, live, holders: await sessionHolders(env, now), ...scope };
  console.warn(JSON.stringify({ event: 'dispatch_no_free_session', max, live, ...scope, holders: snapshot.holders }));
  await setSetting(env, HOLDERS_KEY, JSON.stringify(snapshot), at);
  return snapshot;
}

export async function loadHolders(env: Env): Promise<HoldersSnapshot | null> {
  const raw = await getSetting(env, HOLDERS_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as HoldersSnapshot;
  } catch (error) {
    console.error(JSON.stringify({ event: 'dispatch_holders_unreadable', error: String(error).slice(0, 200) }));
    return null;
  }
}
