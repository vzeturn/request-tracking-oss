import type { Env } from '../env';
import { accountEnv, accountIdOf, type FireTarget } from './accountLanes';

/**
 * Routines per toolchain (RT-0667, ADR 0108). Each project names the toolchain its work needs ('' = not known), and
 * each Claude account may run one routine per toolchain on an environment whose setup script installs only that
 * toolchain, so a woken session does not wait for SDKs it never uses. The hub wakes the routine of the toolchain the
 * waiting request needs and falls back to the account's general routine (ROUTINE_FIRE_URL[_<n>]) when the account has
 * none for it. A toolchain routine spends the same account's quota: usage gates, cool-downs and caps stay per account.
 */
export const TOOLCHAINS = ['web', 'dotnet', 'flutter', 'go'] as const;
export type Toolchain = (typeof TOOLCHAINS)[number];

export const isToolchain = (value: unknown): value is Toolchain =>
  typeof value === 'string' && (TOOLCHAINS as readonly string[]).includes(value);

/** A toolchain as given to save_project or /mcp/dispatch ('' = none), or null when the value is not one. */
export function parseToolchain(value: unknown): Toolchain | '' | null {
  if (typeof value !== 'string') return null;
  const given = value.trim().toLowerCase();
  return given === '' || isToolchain(given) ? given : null;
}

/**
 * The routine of `target`'s account to wake for work of `toolchain`. Its env names follow accountEnv's suffix rule:
 * ROUTINE_FIRE_URL_DOTNET and ROUTINE_FIRE_TOKEN_DOTNET for account 1, ROUTINE_FIRE_URL_DOTNET_2 and
 * ROUTINE_FIRE_TOKEN_DOTNET_2 for account 2, and so on. When either is unset (or the toolchain is '' or unknown) the
 * account's general routine stands in: `target` itself, with toolchain ''.
 */
export function routineFor(env: Env, target: FireTarget, toolchain: string): FireTarget {
  if (isToolchain(toolchain)) {
    const id = accountIdOf(target.name);
    const suffix = toolchain.toUpperCase();
    const url = accountEnv(env, `ROUTINE_FIRE_URL_${suffix}`, id);
    const token = accountEnv(env, `ROUTINE_FIRE_TOKEN_${suffix}`, id);
    if (url && token) return { ...target, url, token, toolchain };
  }
  return { ...target, toolchain: '' };
}

/**
 * Log fields of one wake: `toolchain`, the toolchain of the request the wake was for ('' = none known), and
 * `fallback`, true when that request has a toolchain but the account has no routine for it, so the general one was woken.
 */
export function wakeFields(toolchain: string, routine: FireTarget): { toolchain: string; fallback: boolean } {
  const wanted = isToolchain(toolchain) ? toolchain : '';
  return { toolchain: wanted, fallback: wanted !== '' && routine.toolchain !== wanted };
}

/** A waiting request a wake of a standby round may be for, as candidates() lists it. */
export interface WakeCandidate { id: number; toolchain: string }

/**
 * The request the next wake of a round is for: the first of `queue` (the requests with a free slot, most urgent first)
 * that no earlier wake of the round was for (`wokenFor`), or null when the queue has run out (general routine).
 */
export function nextWake<T extends WakeCandidate>(queue: readonly T[], wokenFor: ReadonlySet<number>): T | null {
  return queue.find((candidate) => !wokenFor.has(candidate.id)) ?? null;
}

/** The toolchain of a project ('' when it has none or does not exist). */
export async function projectToolchain(env: Env, projectId: string): Promise<Toolchain | ''> {
  const row = await env.DB.prepare('SELECT toolchain FROM projects WHERE id = ?').bind(projectId).first<{ toolchain: string }>();
  return isToolchain(row?.toolchain) ? row.toolchain : '';
}
