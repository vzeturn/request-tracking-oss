import type { MiddlewareHandler } from 'hono';
import type { Env } from '../env';
import type { Send } from './fleet';
import { getSetting, setSetting } from './settings';

export const AVAILABILITY_OBJECTIVE = 0.995;
export const SLOW_MS = 1000;
const RETENTION_DAYS = 31;
const ALERT_EVERY_MS = 3_600_000;
/** Below this many requests in a policy's long window the ratio is noise, so the policy stays quiet. */
export const MIN_REQUESTS = 20;

type Policy = { name: 'page' | 'ticket'; burn: number; longMin: number; shortMin: number };
/** Multi-window burn-rate policy (docs/SLO.md): both windows must exceed the burn rate. */
export const POLICIES: readonly Policy[] = [
  { name: 'page', burn: 14.4, longMin: 60, shortMin: 5 },
  { name: 'ticket', burn: 6, longMin: 360, shortMin: 30 },
];

const minuteKey = (ms: number): string => new Date(ms).toISOString().slice(0, 16);
const isSloPath = (path: string): boolean => path.startsWith('/api/') || path === '/mcp' || path.startsWith('/mcp/');

export async function recordRequest(env: Env, now: number, error: boolean, slow: boolean): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO slo_minutes (minute, total, errors, slow) VALUES (?, 1, ?, ?)
     ON CONFLICT(minute) DO UPDATE SET total = total + 1, errors = errors + excluded.errors, slow = slow + excluded.slow`,
  ).bind(minuteKey(now), error ? 1 : 0, slow ? 1 : 0).run();
}

/** Records each /api/* and /mcp* response after it is sent; a failure is logged, never shown to the client. */
export const sloMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const started = Date.now();
  await next();
  const path = new URL(c.req.url).pathname;
  if (!isSloPath(path)) return;
  const finished = Date.now();
  const error = c.res.status >= 500;
  const slow = path.startsWith('/api/') && finished - started > SLOW_MS;
  let ctx: { waitUntil(work: Promise<unknown>): void };
  try {
    ctx = c.executionCtx;
  } catch {
    return; // No execution context (tests, direct fetch): nothing to defer to, so skip recording.
  }
  ctx.waitUntil(recordRequest(c.env, finished, error, slow).catch((e) => {
    console.error(JSON.stringify({ event: 'slo_record_failed', error: String(e) }));
  }));
};

async function windowTotal(env: Env, now: number, minutes: number): Promise<number> {
  const total = await env.DB.prepare('SELECT COALESCE(SUM(total), 0) AS total FROM slo_minutes WHERE minute > ?')
    .bind(minuteKey(now - minutes * 60_000)).first<number>('total');
  return Number(total ?? 0);
}

async function windowRate(env: Env, now: number, minutes: number): Promise<number> {
  const row = await env.DB.prepare('SELECT COALESCE(SUM(total), 0) AS total, COALESCE(SUM(errors), 0) AS errors FROM slo_minutes WHERE minute > ?')
    .bind(minuteKey(now - minutes * 60_000)).first<{ total: number; errors: number }>();
  if (!row || row.total === 0) return 0;
  return row.errors / row.total / (1 - AVAILABILITY_OBJECTIVE);
}

/** Burn rate (error ratio over the allowed ratio) per window in minutes: 1 means exactly on budget. */
export async function burnRates(env: Env, now: number): Promise<Record<number, number>> {
  const out: Record<number, number> = {};
  for (const minutes of [...new Set(POLICIES.flatMap((p) => [p.longMin, p.shortMin]))]) out[minutes] = await windowRate(env, now, minutes);
  return out;
}

export async function checkSlo(env: Env, now: number, send: Send): Promise<void> {
  // Prune first: a failing send must not leave old rows behind.
  await env.DB.prepare('DELETE FROM slo_minutes WHERE minute < ?').bind(minuteKey(now - RETENTION_DAYS * 86_400_000)).run();
  const rates = await burnRates(env, now);
  for (const policy of POLICIES) {
    if (rates[policy.longMin]! < policy.burn || rates[policy.shortMin]! < policy.burn) continue;
    if (await windowTotal(env, now, policy.longMin) < MIN_REQUESTS) continue;
    const key = `slo_alert_${policy.name}`;
    const last = Number(await getSetting(env, key)) || 0;
    if (now - last < ALERT_EVERY_MS) continue;
    await setSetting(env, key, String(now), new Date(now).toISOString());
    await send(
      `SLO burn (${policy.name}): the API error budget burns at ${rates[policy.longMin]!.toFixed(1)}x over ${policy.longMin} min and ${rates[policy.shortMin]!.toFixed(1)}x over ${policy.shortMin} min (limit ${policy.burn}x). See docs/SLO.md.`,
      policy.name === 'page',
    );
  }
}
