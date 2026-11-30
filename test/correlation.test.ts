import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// The wrapper installs at import, so spies must be in place first for it to wrap them.
const info = vi.spyOn(console, 'info').mockImplementation(() => {});
const err = vi.spyOn(console, 'error').mockImplementation(() => {});
const { correlationMiddleware } = await import('../src/services/correlation');

const app = new Hono();
app.use('*', correlationMiddleware);
app.get('/t', (c) => {
  console.info('first');
  console.error(JSON.stringify({ event: 'second' }));
  return c.text('ok');
});

describe('correlation id', () => {
  it('tags every log of a request with the response header id', async () => {
    info.mockClear(); err.mockClear();
    const res = await app.fetch(new Request('https://x/t'));
    const id = res.headers.get('X-Request-Id')!;
    expect(id).toBeTruthy();
    expect(String(info.mock.calls[0]![0])).toContain(`request_id=${id}`);
    expect(JSON.parse(String(err.mock.calls[0]![0]))).toEqual({ event: 'second', request_id: id });
  });
  it('reuses a valid incoming id and replaces an invalid one', async () => {
    const ok = await app.fetch(new Request('https://x/t', { headers: { 'X-Request-Id': 'abc-12345' } }));
    expect(ok.headers.get('X-Request-Id')).toBe('abc-12345');
    const bad = await app.fetch(new Request('https://x/t', { headers: { 'X-Request-Id': 'no good!' } }));
    expect(bad.headers.get('X-Request-Id')).not.toBe('no good!');
  });
});
