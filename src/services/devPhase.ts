import type { Env } from '../env';
import { loadTuning } from './dispatchTuning';
import { isOwnerMode } from './ownerMode';

/**
 * Development phase (RT-1065): while products are still being built, the cloud and hub AI create temporary keys
 * themselves instead of handing that to the iMac or waiting on the owner. Until dispatch tuning's dev_phase_until:
 * - a need no source has stays with the cloud (no requires_imac), which creates the key and writes it to the kit;
 * - a cloud pass may read another project's kit (logged on that project's kit log), e.g. the admin tokens it creates with;
 * - a cloud step-up (set_cloud_kit, request_capability, …) runs at once, like owner mode.
 * Clearing the field (or its expiry) brings back the strict rules of RT-0514 / ADR 0121 with no deploy.
 */
export function devPhaseActive(until: string, now: number): boolean {
  const at = Date.parse(until);
  return until !== '' && Number.isFinite(at) && at > now;
}

export async function isDevPhase(env: Env, now: number = Date.now()): Promise<boolean> {
  return devPhaseActive((await loadTuning(env)).dev_phase_until, now);
}

/** A cloud step-up runs without the owner's tap: owner mode (RT-0712) or the development phase (RT-1065). */
export async function stepUpPreapproved(env: Env, now: number = Date.now()): Promise<boolean> {
  return (await isOwnerMode(env, now)) || (await isDevPhase(env, now));
}
