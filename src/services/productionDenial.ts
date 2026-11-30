import type { Env } from '../env';
import { CLOUD_HOLDER } from './cloudDispatch';

/**
 * RT-1625: a cloud session never runs production steps (fly deploy/scale, a migration on a real database): auto mode
 * refuses them. When the session log shows such a refusal the hub files it as `permission_denied`, lets go the
 * request's claim and marks it for the iMac, so the step moves on instead of the request idling under a stuck session.
 */
export const PRODUCTION_STEP = /\b(fly(ctl)?\s+(deploy|scale|machine)|wrangler\s+(deploy|d1\s+migrations)|db:migrate|npm\s+run\s+migrate)\b/i;

export function isProductionStep(command: string): boolean {
  return PRODUCTION_STEP.test(command);
}

/** Names the step class only (never the command text): "fly deploy", "migration", ... */
export function productionStepName(command: string): string {
  const hit = PRODUCTION_STEP.exec(command)?.[0].toLowerCase().replace(/\s+/g, ' ') ?? 'production';
  return hit.includes('migrat') ? 'migration' : hit;
}

/** Releases the cloud claim of `RT-n` and marks it for the iMac. Returns whether a claim was released. */
export async function handOffToImac(env: Env, requestCode: string, step: string, now: number): Promise<boolean> {
  const id = Number(/^RT-0*(\d+)$/.exec(requestCode)?.[1] ?? 0);
  if (!id) return false;
  const at = new Date(now).toISOString();
  const done = await env.DB.prepare(
    "UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '', requires_imac = 1 WHERE id = ?1 AND status = 'in_progress' AND claimed_by = ?2",
  ).bind(id, CLOUD_HOLDER).run();
  if (!(done.meta.changes ?? 0)) return false;
  await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'rt-hub', 'agent', 'claim_released', ?, ?)")
    .bind(id, `Phiên cloud bị auto mode chặn bước production (${step}); hub nhả quyền giữ và chuyển cho iMac làm bước đó (RT-1625).`, at).run();
  console.info(JSON.stringify({ event: 'production_step_handed_to_imac', request: requestCode, step }));
  return true;
}
