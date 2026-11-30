import { accessKeys, b64url } from './auth';
import { csv, type Env } from './env';

/** The hub's own MCP doors that can sit behind a Cloudflare Access service token (RT-0781, ADR 0111). */
export type McpDoor = 'mcp' | 'cloud' | 'inspect' | 'partner';

interface ServicePayload { aud?: string[] | string; exp?: number; iss?: string; common_name?: string; type?: string }

/**
 * True when `Cf-Access-Jwt-Assertion` is a live service-token JWT of this team and of the MCP Access application:
 * RS256 signature, issuer, audience, expiry, and a `common_name` (a person's token has an e-mail instead, so a person
 * cannot open an MCP door). Never throws: any doubt is `false`.
 */
export async function hasServiceToken(env: Env, request: Request): Promise<boolean> {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  const aud = env.MCP_ACCESS_AUD;
  if (!token || !aud || !env.ACCESS_TEAM_DOMAIN) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64url(parts[0]!))) as { kid?: string; alg?: string };
    const payload = JSON.parse(new TextDecoder().decode(b64url(parts[1]!))) as ServicePayload;
    if (header.alg !== 'RS256' || !header.kid) return false;
    let key = (await accessKeys(env, false)).get(header.kid);
    if (!key) key = (await accessKeys(env, true)).get(header.kid);
    if (!key) return false;
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    return valid && audiences.includes(aud) && payload.iss === `https://${env.ACCESS_TEAM_DOMAIN}` &&
      typeof payload.exp === 'number' && payload.exp * 1000 > Date.now() && typeof payload.common_name === 'string' && payload.common_name !== '';
  } catch (err) {
    console.error('mcp access: service token check failed', err instanceof Error ? err.message : String(err));
    return false;
  }
}

/**
 * Gate for one MCP door. Returns a 403 Response when the door is enforced and the call carries no valid service
 * token (fail closed: enforced + no MCP_ACCESS_AUD refuses everything), otherwise null. A door listed only in
 * MCP_ACCESS_LOG is let through and a warning names it. Unlisted doors are untouched.
 */
export async function mcpAccessGate(env: Env, request: Request, door: McpDoor): Promise<Response | null> {
  const enforce = csv(env.MCP_ACCESS_ENFORCE).includes(door);
  const log = csv(env.MCP_ACCESS_LOG).includes(door);
  if (!enforce && !log) return null;
  if (await hasServiceToken(env, request)) return null;
  if (enforce) {
    return Response.json({ code: 'ACCESS_REQUIRED', message: 'Cloudflare Access service token required on this channel.' }, { status: 403 });
  }
  console.warn(`mcp-access: door ${door} called without a valid Access service token`);
  return null;
}
