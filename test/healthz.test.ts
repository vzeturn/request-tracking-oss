import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { testEnv } from './d1';

describe('/healthz', () => {
  it('reports ok when D1 answers', async () => {
    const res = await app.fetch(new Request('https://x/healthz'), testEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, d1: 'ok' });
  });
  it('answers 503 when D1 is broken', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = { ...testEnv(), DB: { prepare: () => { throw new Error('boom'); } } } as never;
    const res = await app.fetch(new Request('https://x/healthz'), env);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, d1: 'error' });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
