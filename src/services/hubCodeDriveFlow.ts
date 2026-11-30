import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../env';
import { MAX_TICKS, driveTick } from './hubCodeDrive';

/**
 * RT-1687 (ADR 0175): the Workflow class behind the HUB_DRIVE binding. Each tick is one step: a retry of a step whose
 * attempt died (the Worker was replaced mid-step) finds its loops active under this instance and takes them back from
 * their checkpoint (hubCodeLoops.reclaimLoops). Steps hold only what the database holds; nothing lives in the instance.
 */
export class HubCodeDrive extends WorkflowEntrypoint<Env, { startedAt: number }> {
  async run(event: Readonly<WorkflowEvent<{ startedAt: number }>>, step: WorkflowStep): Promise<{ ticks: number }> {
    for (let i = 0; i < MAX_TICKS; i += 1) {
      const result = await step.do(
        `tick-${i}`,
        { retries: { limit: 2, delay: '15 seconds', backoff: 'exponential' }, timeout: '16 minutes' },
        () => driveTick(this.env, event.instanceId),
      );
      if (!result.more) return { ticks: i + 1 };
      await step.sleep(`gap-${i}`, result.idle ? '3 minutes' : '20 seconds');
    }
    return { ticks: MAX_TICKS };
  }
}
