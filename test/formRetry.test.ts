import { describe, expect, it } from 'vitest';
import { RETRY_DELAYS_MS, classifyTenantAnswer, isRetryableStatus, nextRetryDelay, totalRetryMs } from '../web/src/formRetry';

describe('form retry policy', () => {
  it('backs off 2s, 4s, 8s, 16s, 30s then stops', () => {
    const seen: Array<number | null> = [];
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) seen.push(nextRetryDelay(attempt, 'unavailable'));
    expect(seen).toEqual([2000, 4000, 8000, 16000, 30000, null]);
  });
  it('stays within about a minute', () => { expect(totalRetryMs()).toBe(60000); });
  it('never retries success or a fatal error', () => {
    expect(nextRetryDelay(0, 'ok')).toBeNull();
    expect(nextRetryDelay(0, 'fatal')).toBeNull();
  });
  it('rejects bad attempt numbers', () => {
    expect(nextRetryDelay(-1, 'unavailable')).toBeNull();
    expect(nextRetryDelay(1.5, 'unavailable')).toBeNull();
  });
  it('classifies statuses', () => {
    expect([0, 408, 429, 500, 503].every(isRetryableStatus)).toBe(true);
    expect([400, 403, 404].some(isRetryableStatus)).toBe(false);
  });
});

describe('tenant answer classification', () => {
  it('maps answers to retry outcomes', () => {
    expect(classifyTenantAnswer(undefined, null)).toBeNull();
    expect(classifyTenantAnswer({ available: true }, null)).toBe('ok');
    expect(classifyTenantAnswer({ available: false, reason: 'unreachable' }, null)).toBe('unavailable');
    expect(classifyTenantAnswer({ available: false, reason: 'off' }, null)).toBe('permanent');
    expect(classifyTenantAnswer({ available: false, reason: 'forbidden' }, null)).toBe('permanent');
    expect(classifyTenantAnswer(undefined, { status: 503 })).toBe('unavailable');
    expect(classifyTenantAnswer(undefined, { status: 404 })).toBe('fatal');
  });
});
