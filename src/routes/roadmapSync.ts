import { safeEqual, type Env } from '../env';
import { accountOfToken } from '../services/accountLanes';
import { ackRoadmapDoc, roadmapDoc } from '../services/roadmapArtifact';

/**
 * `/cloud/roadmap` (RT-0567): the cloud routine "RT roadmap artifact sync" has no MCP connection to the hub, so it
 * reads the artifact's document here (GET) and reports its write (POST /cloud/roadmap/ack {digest, ok, error}), with
 * its own narrow ROADMAP_SYNC_TOKEN as bearer (it opens nothing else), or a cloud dispatch token.
 */
function allowed(env: Env, token: string): boolean {
  if (!token) return false;
  if (env.ROADMAP_SYNC_TOKEN && safeEqual(token, env.ROADMAP_SYNC_TOKEN)) return true;
  return accountOfToken(env, token) !== null;
}

export async function handleRoadmapSync(env: Env, request: Request, ack: boolean): Promise<Response> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1] ?? '';
  if (!allowed(env, token)) return Response.json({ code: 'UNAUTHENTICATED', message: 'Dispatch token invalid.' }, { status: 401 });
  const headers = { 'Cache-Control': 'no-store' };
  if (!ack) {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    return Response.json(await roadmapDoc(env, 'cloud', Date.now()), { headers });
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const body = (await request.json().catch(() => null)) as { digest?: unknown; ok?: unknown; error?: unknown } | null;
  try {
    await ackRoadmapDoc(env, {
      digest: String(body?.digest ?? ''), ok: body?.ok === true, by: 'cloud',
      error: typeof body?.error === 'string' ? body.error : undefined,
    }, Date.now());
  } catch (error) {
    return Response.json({ code: 'INVALID', message: String(error) }, { status: 400, headers });
  }
  return Response.json({ ok: true }, { headers });
}
