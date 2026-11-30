import { partnerName, publicUrl, roadmapArtifactUrl } from '../deployment';
import type { Env } from '../env';
import { loadRoadmap, type Roadmap } from './roadmap';
import { ROUTINE_BETA } from './sessionRuntime';
import { getSetting, setSetting } from './settings';
import { cloudOff, logCloudOffSkip } from './cloudOff';

/**
 * The shareable roadmap artifact on claude.ai without the iMac (RT-0567). The artifact's page renders one database
 * document (roadmap/live) and cannot reach the hub, so a Claude session with the Artifact tool has to write it. The
 * hub is the single judge of when that is needed: it builds the snapshot here, remembers the digest last written
 * (by the iMac watcher or a cloud session, each acknowledging its write), and when the roadmap changed and nobody
 * wrote it for a while it wakes the cloud routine "RT roadmap artifact sync", at most once per FIRE_GAP_MS. The artifact
 * is the var ROADMAP_ARTIFACT_URL: unset, the hub never wakes the routine.
 */

/** A change the iMac watcher has not written within this long is handed to the cloud routine. */
export const GRACE_MS = 15 * 60_000;
/** At most one wake of the cloud routine in this long. */
export const FIRE_GAP_MS = 30 * 60_000;
const KEY = 'roadmap_artifact';

export type SnapshotSource = 'imac' | 'cloud';

const STATUS_LABEL: Record<string, string> = {
  done: 'Xong', doing: 'Đang làm', wait: 'Đang chờ', todo: 'Chưa bắt đầu', proposed: 'Chờ duyệt', new: 'Chưa có yêu cầu',
};
const waiting = (env: Env): Record<string, string> => ({ owner: 'chờ anh', partner: `chờ ${partnerName(env)}`, scheduled: 'đã hẹn giờ', hub: 'chờ RT khác' });

const code = (id: number): string => `RT-${String(id).padStart(4, '0')}`;
function label(status: string, waitingOn: string, names: Record<string, string>): string {
  const base = STATUS_LABEL[status] ?? status;
  return waitingOn ? `${base} · ${names[waitingOn] ?? waitingOn}` : base;
}

export interface SnapshotItem { status: string; label: string; text: string; codes: string[]; tags: string[]; ai: boolean }
export interface SnapshotStage {
  seq: number; name: string; horizon: string; theme: string; gate: string; done: number; total: number; items: SnapshotItem[];
}
export interface SnapshotOff { status: string; label: string; code: string; title: string }
export interface RoadmapSnapshot {
  done: number; total: number; current_stage: number | null; needs_next_stage: boolean;
  stages: SnapshotStage[]; off_roadmap: SnapshotOff[]; hub_url: string;
}
/** The document the artifact renders: the snapshot plus when and by whom it was written. */
export interface RoadmapDoc extends RoadmapSnapshot { updated_at: string; source: SnapshotSource }

/** Same shape as agent/roadmap_artifact.py snapshot(): plain strings and numbers, no timestamps. */
export function snapshotOf(rm: Roadmap, env: Env): RoadmapSnapshot {
  const names = waiting(env);
  return {
    done: rm.done,
    total: rm.total,
    current_stage: rm.current_stage,
    needs_next_stage: rm.needs_next_stage,
    stages: rm.stages.map((s) => ({
      seq: s.seq, name: s.name, horizon: s.horizon, theme: s.theme, gate: s.gate, done: s.done, total: s.total,
      items: s.items.map((i) => ({
        status: i.status, label: label(i.status, i.waiting_on, names), text: i.text,
        codes: i.requests.map((r) => code(r.id)), tags: [...i.tags], ai: i.origin === 'ai',
      })),
    })),
    off_roadmap: rm.off_roadmap.map((r) => {
      const status = r.status === 'in_progress' ? (r.waiting_on ? 'wait' : 'doing') : 'todo';
      return { status, label: label(status, r.waiting_on, names), code: code(r.id), title: r.title };
    }),
    hub_url: `${publicUrl(env)}/roadmap`,
  };
}

export async function digestOf(snap: RoadmapSnapshot): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(snap)));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ArtifactState {
  /** Digest of the snapshot last written to the artifact, and when and by whom. */
  pushed_digest: string; pushed_at: string; pushed_by: string;
  /** First cron round that saw the current unwritten change. */
  changed_digest: string; changed_seen_at: string;
  fired_at: string; last_error: string;
}
const EMPTY: ArtifactState = {
  pushed_digest: '', pushed_at: '', pushed_by: '', changed_digest: '', changed_seen_at: '', fired_at: '', last_error: '',
};

export async function artifactState(env: Env): Promise<ArtifactState> {
  const raw = await getSetting(env, KEY);
  if (!raw) return { ...EMPTY };
  try {
    return { ...EMPTY, ...(JSON.parse(raw) as Partial<ArtifactState>) };
  } catch (error) {
    console.error(JSON.stringify({ event: 'roadmap_artifact_state_unreadable', error: String(error) }));
    return { ...EMPTY };
  }
}

async function saveState(env: Env, state: ArtifactState, now: number): Promise<void> {
  await setSetting(env, KEY, JSON.stringify(state), new Date(now).toISOString());
}

/** The document to write now, with its digest; changed is false when the artifact already shows it. */
export async function roadmapDoc(env: Env, source: SnapshotSource, now: number): Promise<{ changed: boolean; digest: string; doc: RoadmapDoc }> {
  const snap = snapshotOf(await loadRoadmap(env), env);
  const digest = await digestOf(snap);
  const state = await artifactState(env);
  return { changed: digest !== state.pushed_digest, digest, doc: { ...snap, updated_at: new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z'), source } };
}

/** A writer (iMac watcher or cloud session) reports its write; only a success moves the written digest. */
export async function ackRoadmapDoc(env: Env, ack: { digest: string; ok: boolean; by: SnapshotSource; error?: string }, now: number): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(ack.digest)) throw new Error('digest must be a sha256 hex string');
  const state = await artifactState(env);
  const at = new Date(now).toISOString();
  const next: ArtifactState = ack.ok
    ? { ...state, pushed_digest: ack.digest, pushed_at: at, pushed_by: ack.by, changed_digest: '', changed_seen_at: '', last_error: '' }
    : { ...state, last_error: `${ack.by}: ${(ack.error ?? 'failed').slice(0, 300)}` };
  await saveState(env, next, now);
  console.info(JSON.stringify({ event: ack.ok ? 'roadmap_artifact_written' : 'roadmap_artifact_write_failed', by: ack.by, error: ack.ok ? undefined : next.last_error }));
}

export type FireResult = 'off' | 'unchanged' | 'grace' | 'gap' | 'fired' | 'failed';

/**
 * Cron job: wakes the cloud sync routine when the roadmap changed, nobody wrote it within GRACE_MS and the last wake
 * is FIRE_GAP_MS old. Never throws: a failed wake is logged and kept in last_error, so the other cron jobs run.
 */
export async function fireRoadmapSync(env: Env, now = Date.now(), fetcher: typeof fetch = fetch): Promise<FireResult> {
  try {
    if (!env.ROADMAP_FIRE_URL || !env.ROADMAP_FIRE_TOKEN || roadmapArtifactUrl(env) === '') return 'off';
    const snap = snapshotOf(await loadRoadmap(env), env);
    const digest = await digestOf(snap);
    let state = await artifactState(env);
    if (digest === state.pushed_digest) return 'unchanged';
    const at = new Date(now).toISOString();
    if (state.changed_digest !== digest) {
      // The artifact went stale at the first unwritten change; a later change keeps that start, so a busy roadmap
      // cannot postpone the wake forever.
      state = { ...state, changed_digest: digest, changed_seen_at: state.changed_seen_at || at };
      await saveState(env, state, now);
    }
    const seen = Date.parse(state.changed_seen_at);
    if (now - seen < GRACE_MS) return 'grace'; // the iMac watcher may still write it
    if (state.fired_at && now - Date.parse(state.fired_at) < FIRE_GAP_MS) return 'gap';
    // RT-1312: no cloud routine is woken while cloud dispatch is off; the iMac watcher writes the artifact.
    if (await cloudOff(env, now)) { logCloudOffSkip('roadmap_sync'); return 'off'; }
    const fresh = { ...state, fired_at: at };
    await saveState(env, fresh, now);
    const response = await fetcher(env.ROADMAP_FIRE_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.ROADMAP_FIRE_TOKEN}`, 'anthropic-beta': ROUTINE_BETA,
        'anthropic-version': '2023-06-01', 'content-type': 'application/json',
      },
      body: '{}',
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      await saveState(env, { ...fresh, last_error: `wake HTTP ${response.status}: ${detail}` }, now);
      console.warn(JSON.stringify({ event: 'roadmap_sync_fire_failed', status: response.status, detail }));
      return 'failed';
    }
    console.info(JSON.stringify({ event: 'roadmap_sync_fired', unwritten_minutes: Math.floor((now - seen) / 60_000) }));
    return 'fired';
  } catch (error) {
    console.error(JSON.stringify({ event: 'roadmap_sync_fire_failed', error: String(error).slice(0, 300) }));
    try {
      const state = await artifactState(env);
      await saveState(env, { ...state, last_error: `wake: ${String(error).slice(0, 300)}` }, now);
    } catch (inner) {
      console.error(JSON.stringify({ event: 'roadmap_artifact_state_save_failed', error: String(inner) }));
    }
    return 'failed';
  }
}
