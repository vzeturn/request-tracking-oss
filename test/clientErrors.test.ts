import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/env';
import { clientErrorReport } from '../src/services/clientErrors';

const actor = (id: string): Actor => ({ id, name: 'A', kind: 'partner' }) as unknown as Actor;

describe('client error reports', () => {
  it('keeps the role, the route and a scrubbed message, never the address or query string', () => {
    const report = clientErrorReport(actor('a@example.test'), {
      id: 'ab12cd34', page: '/r/RT-0317?q=secret word', message: 'TypeError: x for b@example.test 0901234567',
      stack: 'at Bubble', component: 'in Bubble',
    }, 0)!;
    expect(report).toMatchObject({ event: 'client_error', id: 'ab12cd34', role: 'partner', page: '/r/RT-0317', stack: 'at Bubble' });
    expect(report.message).toBe('TypeError: x for <email> <number>');
    expect(JSON.stringify(report)).not.toContain('a@example.test');
  });

  it('accepts ten reports a minute per person and drops the rest', () => {
    const who = actor('loop@example.test');
    const sent = Array.from({ length: 12 }, () => clientErrorReport(who, { message: 'boom' }, 120_000));
    expect(sent.filter(Boolean)).toHaveLength(10);
    expect(clientErrorReport(who, { message: 'boom' }, 180_000)).not.toBeNull();
  });
});
