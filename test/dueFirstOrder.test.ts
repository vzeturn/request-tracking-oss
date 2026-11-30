import { describe, expect, it } from 'vitest';
import { capWho } from '../src/services/capFullReason';

describe('RT-1645 capWho', () => {
  it('names the holders and the overdue requests left waiting, oldest first as given', async () => {
    const env = { DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [{ id: 1550 }, { id: 1620 }, { id: 1141 }] }) }) }) } } as never;
    const now = Date.parse('2026-11-29T18:00:00Z');
    const text = await capWho(env, now, 'account-3', 60_000, [
      { id: 1306, due_since: '2026-11-29T09:49:00Z' }, { id: 1561, due_since: '2026-11-29T11:30:00Z' }, { id: 7 },
    ]);
    expect(text).toContain('giữ slot: RT-1550, RT-1620, RT-1141');
    expect(text).toContain('RT-1306 quá hạn 491 phút');
    expect(text).toContain('RT-1561 quá hạn 390 phút');
    expect(text).not.toContain('RT-7 ');
  });
});
