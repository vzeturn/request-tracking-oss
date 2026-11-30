import { AppError, type Env } from '../env';
import { runnerConfigured } from './codeRunner';

/**
 * RT-1621 (ADR 0168): client of the code runner's ship endpoint (deploy/code-runner/ship.mjs). The start call carries the
 * project's deploy secrets in its body over HTTPS; the runner puts them in the gate's environment only and never echoes
 * them. Bearer CODE_RUNNER_TOKEN, as for every runner call; nothing here is logged.
 */

export interface ShipStart { cmd: string; timeout_s: number; env: Record<string, string>; secrets: Record<string, string> }
export type ShipStatus = { state: 'running' } | { state: 'done'; exit: number | null; timed_out: boolean; ms: number; output: string };

export interface ShipRunner {
  start(job: string, input: ShipStart): Promise<void>;
  /** null when the runner has no ship for the job (machine restarted, result expired). */
  status(job: string): Promise<ShipStatus | null>;
}

const CALL_MS = 60_000;

export function httpShipRunner(env: Env): ShipRunner | null {
  if (!runnerConfigured(env)) return null;
  const base = String(env.CODE_RUNNER_URL).replace(/\/+$/, '');
  const token = String(env.CODE_RUNNER_TOKEN);
  const call = async (method: string, job: string, body?: string): Promise<{ status: number; text: string }> => {
    const res = await fetch(`${base}/jobs/${job}/ship`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body,
      signal: AbortSignal.timeout(CALL_MS),
    });
    return { status: res.status, text: await res.text() };
  };
  return {
    async start(job, input) {
      const res = await call('POST', job, JSON.stringify(input));
      // The runner's error body never carries the secrets (it refuses names, not values); kept short anyway. 409 (other
      // jobs open: a gate runs alone) and 429 (no slot) mean busy, so the hub tries on a later tick (RT-1621 review).
      if (res.status !== 202) throw new AppError([409, 429].includes(res.status) ? res.status : 502, 'CODE_RUNNER', `runner ship start: ${res.status} ${res.text.slice(0, 200)}`);
    },
    async status(job) {
      const res = await call('GET', job);
      if (res.status === 404) return null;
      if (res.status !== 200) throw new AppError(502, 'CODE_RUNNER', `runner ship status: ${res.status} ${res.text.slice(0, 200)}`);
      return JSON.parse(res.text) as ShipStatus;
    },
  };
}
