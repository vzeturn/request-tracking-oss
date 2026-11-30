import { anthropicOpsClient } from '../ai/opsAgent';
import type { Env } from '../env';
import { httpRunner } from './codeRunner';
import { runHubCode } from './hubCode';
import { loadEasyTuning } from './hubEasyRuns';
import { shipOnMerged } from './hubShip';

/**
 * One run of the hub code lane: what the cron's job `hub_code` and a drive step (hubCodeDrive.ts) both do. `owner`
 * (RT-1687) is the Workflow instance of a drive; '' for a cron tick.
 */
const BACKGROUND_CLIENT = { timeoutMs: 300_000, maxRetries: 1, lane: 'background', gateway: true } as const;

export async function hubCodeTick(env: Env, now: number, deadline: number, owner = ''): Promise<void> {
  await runHubCode(env, now, await loadEasyTuning(env, now), {
    client: anthropicOpsClient(env, BACKGROUND_CLIENT), runner: httpRunner(env), deadline,
    // RT-1621 (ADR 0168): a final merge queues a ship job (deploy, version, verify, deliver); slices wait for the last one.
    onMerged: shipOnMerged,
    ...(owner ? { owner } : {}),
  });
}
