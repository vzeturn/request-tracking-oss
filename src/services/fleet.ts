import { autonomyPause, pausedMessage } from './autonomyPause';
import { invalid, notFound, type Env } from '../env';
import { DUE_LEASE_COLUMNS, dueIdleMinutes, holdFacts, holderSeenAt, isStaleDueLease, recordDueLeaseRevoked, type DueLeaseRow } from './dueLeases';
import { requestCode } from '../shared';
import { cloudFirst } from './cloudDispatch';
import { cloudOff } from './cloudOff';
import { getSetting, setSetting } from './settings';
import { opsHold } from './opsAgent';

/** The one machine that works requests marked "bắt buộc iMac xử lý" (RT-0427). */
export const IMAC_MACHINE = 'imac';

async function requiresImac(env: Env, id: number): Promise<boolean> {
  const row = await env.DB.prepare('SELECT requires_imac FROM requests WHERE id = ?').bind(id).first<{ requires_imac: number }>();
  return row?.requires_imac === 1;
}

/**
 * Several machines run the watcher, each with its own AI plan (ADR 0022). Each one checks in with what it can take
 * on and which projects it has checked out; before it hands a request to a session it claims the request for a
 * while, so two machines never work the same request, and a machine with much more room left gets the work instead.
 */

/** A machine that has not checked in for this long is not counted on; past SILENT_MS the owner is alerted. */
export const LIVE_MS = 3 * 60_000;
export const SILENT_MS = 10 * 60_000;
/** A machine with at least this many more free units than the asking one should take a new request instead. */
const BETTER_BY = 2;
const LEASE_MINUTES = { min: 10, max: 24 * 60, default: 120 };
const MACHINE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface Machine {
  id: string; name: string; note: string; free_units: number; weekly_pct: number | null; projects: string[]; seen_at: string;
}

interface MachineRow {
  id: string; name: string; note: string; free_units: number; weekly_pct: number | null; projects: string; alerted: number; seen_at: string;
}

export interface CheckinInput {
  offline?: unknown; note?: unknown; machine?: unknown; name?: unknown; free_units?: unknown; weekly_pct?: unknown; projects?: unknown;
}

function machineId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!MACHINE_ID.test(id)) throw invalid('machine phải là chữ thường, số hoặc gạch ngang (tối đa 40 ký tự).', { machine: 'Không hợp lệ.' });
  return id;
}

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function projectList(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch (error) {
    console.error(JSON.stringify({ event: 'machine_projects_unreadable', error: String(error) }));
    return [];
  }
}

const toMachine = (row: MachineRow): Machine => ({
  id: row.id, name: row.name, note: row.note, free_units: row.free_units, weekly_pct: row.weekly_pct,
  projects: projectList(row.projects), seen_at: row.seen_at,
});

async function machineRows(env: Env): Promise<MachineRow[]> {
  const { results } = await env.DB.prepare('SELECT * FROM machines ORDER BY id').all<MachineRow>();
  return results;
}

/** Note of a machine whose watcher said it is shutting down on purpose (the owner turned the machine off). */
export const OFFLINE_NOTE = 'offline';

/** Every machine that checked in within LIVE_MS of `now`, except one that signed off on purpose. */
export async function liveMachines(env: Env, now: number): Promise<Machine[]> {
  return (await machineRows(env)).filter((row) => row.note !== OFFLINE_NOTE && now - Date.parse(row.seen_at) <= LIVE_MS).map(toMachine);
}

/**
 * The watcher is stopping because its machine shuts down on purpose (RT-0482): the machine is no longer counted on, its
 * leases are released at once so the cloud takes that work, and no "stopped checking in" alert follows (alerted = 1).
 */
async function signOff(env: Env, id: string, at: string): Promise<{ ok: true; at: string; machines: Machine[] }> {
  await env.DB.batch([
    env.DB.prepare('UPDATE machines SET note = ?, free_units = 0, alerted = 1, seen_at = ? WHERE id = ?').bind(OFFLINE_NOTE, at, id),
    env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE claimed_by = ?").bind(id),
  ]);
  return { ok: true, at, machines: await liveMachines(env, Date.parse(at)) };
}

/**
 * A watcher is alive. Without `machine` (a watcher from before ADR 0022) only the shared heartbeat is written; with
 * it, the machine's row is kept too and the machines that are live come back, so the watcher knows its peers.
 */
export async function watcherCheckin(env: Env, input: CheckinInput | string): Promise<{ ok: true; at: string; machines?: Machine[]; cloud_off?: boolean }> {
  const raw: CheckinInput = typeof input === 'string' ? { note: input } : input;
  const at = new Date().toISOString();
  const note = (typeof raw.note === 'string' ? raw.note : '').slice(0, 200);
  const setting = (key: string, value: string) => env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, value, at);
  const writes = [setting('watcher_seen_at', at), setting('watcher_note', note)];
  if (raw.machine === undefined) {
    await env.DB.batch(writes);
    return { ok: true, at };
  }
  const id = machineId(raw.machine);
  if (raw.offline === true) return signOff(env, id, at);
  const name = (typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id).slice(0, 60);
  const projects = Array.isArray(raw.projects) ? raw.projects.filter((p): p is string => typeof p === 'string').slice(0, 200) : [];
  await env.DB.batch([
    ...writes,
    env.DB.prepare(
      `INSERT INTO machines (id, name, note, free_units, weekly_pct, projects, alerted, seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, note = excluded.note, free_units = excluded.free_units,
         alerted = CASE WHEN machines.note = '${OFFLINE_NOTE}' THEN 0 ELSE machines.alerted END,
         weekly_pct = excluded.weekly_pct, projects = excluded.projects, seen_at = excluded.seen_at`,
    ).bind(id, name, note, num(raw.free_units) ?? 0, num(raw.weekly_pct), JSON.stringify(projects), at, at),
  ]);
  // RT-1312: cloud_off tells the watcher to take ordinary work too (the cloud takes none while it is off).
  return { ok: true, at, machines: await liveMachines(env, Date.parse(at)), cloud_off: await cloudOff(env, Date.parse(at)) };
}

export interface ClaimResult { claimed: boolean; holder: string; claim_until: string; reason: string }

/**
 * Takes a request for one machine until the lease runs out (renewing it when the machine already holds it). Refused
 * while another machine's lease runs, and for a request nobody holds yet when another live machine that has the
 * project checked out has BETTER_BY more free units: that machine picks it up on its own round.
 */
export async function claimWork(
  env: Env, input: { machine?: unknown; id?: unknown; lease_minutes?: unknown; release?: unknown }, now = Date.now(),
): Promise<ClaimResult> {
  const machine = machineId(input.machine);
  const id = typeof input.id === 'number' && Number.isInteger(input.id) ? input.id : Number.NaN;
  if (Number.isNaN(id)) throw invalid('Thiếu id.', { id: 'Bắt buộc.' });
  if (input.release === true) return releaseWork(env, machine, id, now);
  const lease = Math.min(LEASE_MINUTES.max, Math.max(LEASE_MINUTES.min, num(input.lease_minutes) ?? LEASE_MINUTES.default));
  const row = await env.DB.prepare(`SELECT ${DUE_LEASE_COLUMNS} FROM requests WHERE id = ?`).bind(id).first<DueLeaseRow>();
  if (!row) throw notFound();
  const pause = await autonomyPause(env);
  if (pause.paused) return { claimed: false, holder: '', claim_until: '', reason: pausedMessage(pause) };
  const at = new Date(now).toISOString();
  const held = row.claimed_by !== '' && row.claimed_by !== machine && row.claim_until > at;
  if (held) return { claimed: false, holder: row.claimed_by, claim_until: row.claim_until, reason: `đang do máy ${row.claimed_by} làm` };
  // Freshly approved work the hub's ops agent can settle without code is kept for it (ADR 0027); work the cloud can do
  // is left to it (cloud-first, RT-0281).
  if (row.claimed_by === machine && isStaleDueLease(row, now)) {
    // The cap on a due scheduled request: a lease nobody works for DUE_IDLE_MS is not renewed (RT-0392, ADR 0065).
    const idle = dueIdleMinutes(row, now);
    const seen = await holderSeenAt(env, machine);
    const released = await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by = ? AND claim_until = ?")
      .bind(id, machine, row.claim_until).run();
    // The cron may have released the same lease meanwhile; it already wrote the event then.
    if (released.meta.changes ?? 0) await recordDueLeaseRevoked(env, row, seen, idle, now);
    console.warn(JSON.stringify({ event: 'due_lease_revoked', request: requestCode(id), holder: machine, reason: 'renewal_refused_idle', due: row.waiting_until, idle_minutes: idle, ...holdFacts(row, seen) }));
    return { claimed: false, holder: '', claim_until: '', reason: `đến hạn nhưng không ai làm từ ${idle} phút; trả lại cho phiên khác nhận` };
  }
  const imacOnly = await requiresImac(env, id);
  if (imacOnly && machine !== IMAC_MACHINE) {
    return { claimed: false, holder: '', claim_until: '', reason: 'bắt buộc iMac xử lý (RT-0427)' };
  }
  const hold = row.claimed_by === machine ? '' : (await opsHold(env, id, now)) || (await cloudFirst(env, id, now));
  if (hold) return { claimed: false, holder: '', claim_until: '', reason: hold };
  if (row.claimed_by !== machine && !imacOnly) {
    const live = await liveMachines(env, now);
    const mine = live.find((m) => m.id === machine)?.free_units ?? 0;
    const better = live
      .filter((m) => m.id !== machine && m.projects.includes(row.project_id) && m.free_units >= mine + BETTER_BY)
      .sort((a, b) => b.free_units - a.free_units)[0];
    if (better) return { claimed: false, holder: '', claim_until: '', reason: `máy ${better.id} còn nhiều sức hơn (${better.free_units} so với ${mine})` };
  }
  const until = new Date(now + lease * 60_000).toISOString();
  // claimed_at moves on a fresh claim, on retaking a lapsed lease and on a renewal of a due request that is not stale:
  // the watcher hands a due request to a session through claim_work, and that session gets DUE_IDLE_MS to show work.
  // The cap still holds: each renewal buys at most DUE_IDLE_MS of silence (RT-0392, ADR 0065).
  const done = await env.DB.prepare(
    `UPDATE requests SET claimed_by = ?1, claim_until = ?2, claim_renewed_at = ?5, claim_account = ?1, claimed_at = CASE WHEN claimed_by = ?1 AND claim_until > ?4
        AND NOT (waiting_on = 'scheduled' AND waiting_until <> '' AND waiting_until <= ?4) THEN claimed_at ELSE ?5 END
      WHERE id = ?3 AND (claimed_by IN ('', ?1) OR claim_until <= ?4)`,
  ).bind(machine, until, id, at, at).run();
  if (!done.meta.changes) {
    const current = await env.DB.prepare('SELECT claimed_by, claim_until FROM requests WHERE id = ?').bind(id).first<{ claimed_by: string; claim_until: string }>();
    return { claimed: false, holder: current?.claimed_by ?? '', claim_until: current?.claim_until ?? '', reason: 'máy khác vừa nhận trước' };
  }
  if (row.claimed_by !== machine) console.info(JSON.stringify({ event: 'work_claimed', request: requestCode(id), machine, until }));
  return { claimed: true, holder: machine, claim_until: until, reason: '' };
}

/**
 * A machine gives back a lease it took but cannot work now (its session ceiling is full): without this the lease sat
 * for its full two hours with no session, and the cloud could not take the request meanwhile.
 */
async function releaseWork(env: Env, machine: string, id: number, now: number): Promise<ClaimResult> {
  const at = new Date(now).toISOString();
  const done = await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by = ?")
    .bind(id, machine).run();
  if (done.meta.changes ?? 0) {
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', 'claim_released', ?, ?)")
      .bind(id, machine, `Máy ${machine} trả lại quyền giữ vì chưa có chỗ mở phiên; ${(await cloudOff(env, now)) ? 'máy nhận lại khi có chỗ (cloud đang tắt, RT-1312)' : 'cloud nhận ngay'}.`, at).run();
    console.info(JSON.stringify({ event: 'work_released', request: requestCode(id), machine }));
  }
  return { claimed: false, holder: '', claim_until: '', reason: 'released' };
}

const minutes = (ms: number): string => {
  const total = Math.max(1, Math.round(ms / 60_000));
  return total < 60 ? `${total} phút` : `${Math.floor(total / 60)} giờ ${total % 60} phút`;
};

/**
 * An owner notice from a cron job (watcher silent, health, SLO, infra, vault rotation...); `call` marks one that needs
 * the owner now. Since ADR 0116 it is a structured log line (ops.ts logNotice), no longer a Discord post.
 */
export type Send = (message: string, call: boolean) => Promise<void>;
export type WatchState = 'ok' | 'alerted' | 'recovered' | 'silent' | 'unknown';

/** The legacy single heartbeat, for an installation where no watcher reports its machine yet. */
async function checkHeartbeat(env: Env, now: number, send: Send): Promise<WatchState> {
  const seen = await getSetting(env, 'watcher_seen_at');
  if (!seen) return 'unknown';
  const at = new Date(now).toISOString();
  const quiet = now - Date.parse(seen);
  if (quiet > SILENT_MS) {
    if (!(await setSetting(env, 'watcher_alert', '1', at))) return 'silent';
    await send(
      `🚨 **Watcher đã ngừng điểm danh ${minutes(quiet)}.** Yêu cầu mới duyệt và câu trả lời sẽ không được giao cho AI cho đến khi máy chạy lại. ` +
      'Kiểm tra máy (nguồn, mạng, đăng nhập) rồi mở lại watcher.', true,
    );
    return 'alerted';
  }
  if (await getSetting(env, 'watcher_alert') === '1' && await setSetting(env, 'watcher_alert', '', at)) {
    await send('✅ Watcher đã điểm danh trở lại, việc giao yêu cầu cho AI tiếp tục bình thường.', false);
    return 'recovered';
  }
  return 'ok';
}

/**
 * The watchers are what hand requests to sessions; when one goes quiet its machine's work stops and nobody would
 * notice. One alert per machine when its check-ins stop, one message when they return. The result is the worst state.
 */
export async function checkWatcher(env: Env, now: number, send: Send): Promise<WatchState> {
  const rows = await machineRows(env);
  if (rows.length === 0) return checkHeartbeat(env, now, send);
  const states: WatchState[] = [];
  for (const row of rows) {
    const quiet = now - Date.parse(row.seen_at);
    if (row.note === OFFLINE_NOTE) { states.push('ok'); continue; }
    if (quiet > SILENT_MS) {
      const flipped = await env.DB.prepare('UPDATE machines SET alerted = 1 WHERE id = ? AND alerted = 0').bind(row.id).run();
      if (!flipped.meta.changes) { states.push('silent'); continue; }
      const others = rows.filter((r) => r.id !== row.id && now - Date.parse(r.seen_at) <= SILENT_MS).length;
      await send(
        `🚨 **Watcher trên máy ${row.name} đã ngừng điểm danh ${minutes(quiet)}.** ` +
        (others ? `${others} máy khác vẫn chạy và nhận tiếp yêu cầu mới; việc máy này đang giữ chờ đến khi hết hạn giữ. ` : 'Không còn máy nào nhận yêu cầu cho AI. ') +
        `Kiểm tra máy ${row.name} (nguồn, mạng, đăng nhập) rồi mở lại watcher.`, true,
      );
      states.push('alerted');
    } else if (row.alerted) {
      const flipped = await env.DB.prepare('UPDATE machines SET alerted = 0 WHERE id = ? AND alerted = 1').bind(row.id).run();
      if (flipped.meta.changes) {
        await send(`✅ Watcher trên máy ${row.name} đã điểm danh trở lại.`, false);
        states.push('recovered');
      } else states.push('ok');
    } else states.push('ok');
  }
  for (const state of ['alerted', 'silent', 'recovered'] as const) if (states.includes(state)) return state;
  return 'ok';
}

/** One line for the digest: every machine and whether it runs. */
export async function watcherLine(env: Env, now: number): Promise<string> {
  const rows = await machineRows(env);
  if (rows.length === 0) {
    const seen = await getSetting(env, 'watcher_seen_at');
    return !seen ? 'chưa điểm danh lần nào' : now - Date.parse(seen) > SILENT_MS ? `ĐÃ NGỪNG ${minutes(now - Date.parse(seen))}` : 'đang chạy';
  }
  return rows.map((row) => {
    const quiet = now - Date.parse(row.seen_at);
    if (row.note === OFFLINE_NOTE) return `${row.name} đã tắt có chủ đích`;
    return `${row.name} ${quiet > SILENT_MS ? `ĐÃ NGỪNG ${minutes(quiet)}` : `đang chạy (còn ${row.free_units} đơn vị)`}`;
  }).join(' · ');
}
