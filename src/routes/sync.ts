// Device doors of machine sync (ADR 0038), mounted at /api/sync ahead of the people API: each call authenticates
// with the device's own bearer, never with a session cookie. Also the two public bootstrap files under /sync/.
import { Hono } from 'hono';
import { AppError, invalid, type Env } from '../env';
import { clientIp, deviceAuth, enrolDevice, openVault, sealVault, setRecovery, syncStateFor } from '../services/sync';

type App = { Bindings: Env };
export const syncApi = new Hono<App>();

// 409s carry what the client needs to recover (`latest`, `expected`) at the top level, as the ADR documents.
syncApi.onError((error, c) => {
  if (error instanceof AppError) {
    const extra: Record<string, unknown> = {};
    if (error.fields?.latest !== undefined) extra.latest = Number(error.fields.latest);
    if (error.fields?.expected !== undefined) extra.expected = error.fields.expected.split(',').filter(Boolean);
    return c.json({ code: error.code, message: error.message, fields: error.fields, ...extra }, error.status as 400);
  }
  console.error(JSON.stringify({ event: 'sync_unhandled_error', path: new URL(c.req.url).pathname, error: String(error) }));
  return c.json({ code: 'INTERNAL', message: 'Lỗi hệ thống.' }, 500);
});

async function body(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json();
    if (value && typeof value === 'object') return value as Record<string, unknown>;
  } catch {
    // Same answer as a non-object body below.
  }
  throw invalid('Nội dung gửi lên không phải JSON hợp lệ.');
}

syncApi.post('/enrol', async (c) => {
  const ip = clientIp(c.req.raw);
  const result = await enrolDevice(c.env, await body(c), ip);
  return c.json(result, 201);
});

syncApi.get('/state', async (c) => {
  const device = await deviceAuth(c.env, c.req.raw, false);
  return c.json(await syncStateFor(c.env, device, clientIp(c.req.raw)));
});

syncApi.get('/vault/:version', async (c) => {
  const device = await deviceAuth(c.env, c.req.raw, true);
  const version = Number(c.req.param('version'));
  if (!Number.isInteger(version) || version <= 0) throw invalid('Phiên bản không hợp lệ.');
  return openVault(c.env, device, version, clientIp(c.req.raw));
});

syncApi.put('/vault', async (c) => {
  const device = await deviceAuth(c.env, c.req.raw, true);
  return c.json(await sealVault(c.env, device, {
    base: c.req.query('base'),
    sha256: c.req.header('X-Sha256'),
    recipients: c.req.header('X-Recipients'),
    length: Number(c.req.header('Content-Length') ?? NaN),
    body: c.req.raw.body,
  }, clientIp(c.req.raw)));
});

syncApi.post('/recovery', async (c) => {
  const device = await deviceAuth(c.env, c.req.raw, true);
  return c.json(await setRecovery(c.env, device, await body(c), clientIp(c.req.raw)));
});

syncApi.all('*', (c) => c.json({ code: 'NOT_FOUND', message: 'Không có đường dẫn này.' }, 404));

/**
 * `/sync/bootstrap.sh` and `/sync/hubsync.py` (no secrets) let a blank Mac start. They live in R2 under
 * `sync/public/<name>`, uploaded at release time by the agent slice (`wrangler r2 object put`); 404 until then.
 */
export const PUBLIC_SYNC_FILES: Record<string, string> = {
  'bootstrap.sh': 'text/x-shellscript; charset=utf-8',
  'hubsync.py': 'text/x-python; charset=utf-8',
};

export async function servePublicSyncFile(env: Env, name: string): Promise<Response> {
  const type = PUBLIC_SYNC_FILES[name];
  const object = type ? await env.FILES.get(`sync/public/${name}`) : null;
  if (!type || !object) return new Response('not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  return new Response(object.body, { headers: { 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' } });
}
