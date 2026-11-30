import { describe, expect, it } from 'vitest';
import { checkWatcher, logNotice, watcherCheckin, type Send } from '../src/services/ops';
import { testEnv } from './d1';

const outbox = () => {
  const sent: Array<{ content: string; call: boolean }> = [];
  const send: Send = async (message, call) => { sent.push({ content: message, call }); };
  return { sent, send };
};

describe('watcher heartbeat', () => {
  it('alerts once when check-ins stop and says so once when they return', async () => {
    const env = testEnv();
    const { sent, send } = outbox();
    const now = Date.now();
    expect(await checkWatcher(env, now, send)).toBe('unknown');
    await watcherCheckin(env, 'pid 1');
    expect(await checkWatcher(env, now + 5 * 60_000, send)).toBe('ok');
    expect(await checkWatcher(env, now + 11 * 60_000, send)).toBe('alerted');
    expect(await checkWatcher(env, now + 16 * 60_000, send)).toBe('silent');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ call: true });
    expect(sent[0]!.content).toContain('ngừng điểm danh');
    await watcherCheckin(env, 'pid 2');
    expect(await checkWatcher(env, Date.now() + 1000, send)).toBe('recovered');
    expect(await checkWatcher(env, Date.now() + 2000, send)).toBe('ok');
    expect(sent).toHaveLength(2);
  });
});

describe('owner notices', () => {
  it('are structured log lines, not Discord posts (ADR 0116)', async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      await logNotice('Watcher ngừng điểm danh', true);
    } finally {
      console.log = original;
    }
    expect(JSON.parse(lines[0]!)).toEqual({ event: 'owner_notice', call: true, text: 'Watcher ngừng điểm danh' });
  });
});
