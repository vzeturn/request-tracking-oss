/** Retry policy for form calls that depend on the project's machine, which may be asleep (RT-0366). */
export const RETRY_DELAYS_MS: readonly number[] = [2000, 4000, 8000, 16000, 30000];

export type RetryOutcome = 'ok' | 'unavailable' | 'fatal';

/**
 * Milliseconds to wait before the next try, or null to stop.
 * `attempt` is the number of retries already made (0 after the first failed call).
 */
export function nextRetryDelay(attempt: number, outcome: RetryOutcome, delays: readonly number[] = RETRY_DELAYS_MS): number | null {
  if (outcome !== 'unavailable') return null;
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= delays.length) return null;
  return delays[attempt] ?? null;
}

/** An HTTP failure worth retrying: no network (status 0), a gateway/timeout error or throttling. Not 4xx like 404. */
export function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

/** Total waiting time of the whole policy. */
export const totalRetryMs = (delays: readonly number[] = RETRY_DELAYS_MS): number => delays.reduce((sum, d) => sum + d, 0);

/** What a tenant-list answer means for retrying: only a project that cannot be reached is worth another try. */
export function classifyTenantAnswer(
  answer: { available: boolean; reason?: 'unreachable' | 'off' | 'forbidden' } | undefined, error: { status: number } | null,
): RetryOutcome | 'permanent' | null {
  if (error) return isRetryableStatus(error.status) ? 'unavailable' : 'fatal';
  if (!answer) return null;
  if (answer.available) return 'ok';
  return answer.reason === 'unreachable' ? 'unavailable' : 'permanent';
}
