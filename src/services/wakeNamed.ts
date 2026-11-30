import type { Env } from '../env';
import { requestCode } from '../shared';
import { getSetting, setSetting } from './settings';

/**
 * The request each routine fire named, per account (RT-1546). A fire names the request its wake is for (nextWake over
 * wakeSlots, which skips the requests a live waiter of the project takes), but the woken session's first ask carries
 * only the project, so dispatchBatch handed the project's queue head instead: on 28/11 the fire said RT-1092 while the
 * batch was RT-1411. The fire round records the named request here; the account's next batch of that project starts
 * with it while it is still free, and the entry is used once.
 */
export const WAKE_NAMED_MS = 30 * 60_000;
/** Entries kept per account (a round wakes at most a few sessions per account). */
const MAX_NAMED = 20;

interface NamedWake { id: number; project: string; at: number }

const key = (account: string): string => `wake_named:${account}`;

async function readNamed(env: Env, account: string, now: number): Promise<NamedWake[]> {
  const raw = await getSetting(env, key(account));
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'wake_named_unreadable', account, error: String(error).slice(0, 160) })); // rewritten on the next fire
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((n): n is NamedWake => typeof n?.id === 'number' && typeof n?.project === 'string' && typeof n?.at === 'number'
    && now - n.at < WAKE_NAMED_MS);
}

/** Records the request a successful fire of `account` named. A failure is logged: the wake already went out. */
export async function noteWakeNamed(env: Env, account: string, wake: { id: number; project_id: string }, now: number): Promise<void> {
  try {
    const named = [...await readNamed(env, account, now), { id: wake.id, project: wake.project_id, at: now }].slice(-MAX_NAMED);
    await setSetting(env, key(account), JSON.stringify(named), new Date(now).toISOString());
  } catch (error) {
    console.error(JSON.stringify({ event: 'wake_named_record_failed', account, request: requestCode(wake.id), error: String(error).slice(0, 200) }));
  }
}

/**
 * The request the oldest fresh fire of `account` named for `project`, when it is among `free` (the project's
 * candidates now); null when there is none or it was taken meanwhile. The entry is used up either way.
 */
export async function takeWakeNamed(env: Env, account: string, project: string, free: readonly number[], now: number): Promise<number | null> {
  if (!account || !project) return null;
  const named = await readNamed(env, account, now);
  const index = named.findIndex((n) => n.project === project);
  if (index < 0) return null;
  const [entry] = named.splice(index, 1);
  await setSetting(env, key(account), JSON.stringify(named), new Date(now).toISOString());
  if (entry && free.includes(entry.id)) return entry.id;
  console.info(JSON.stringify({ event: 'wake_named_taken', account, request: entry ? requestCode(entry.id) : '', project }));
  return null;
}

/** `pool` with the request `id` first (unchanged when it is null or not in the pool). */
export function namedFirst<T extends { id: number }>(pool: readonly T[], id: number | null): T[] {
  return id === null ? [...pool] : [...pool.filter((c) => c.id === id), ...pool.filter((c) => c.id !== id)];
}
