import { Hono } from 'hono';
import { AppError, invalid, type Actor, type Env } from '../env';
import { webActor } from '../auth';
import type { Ctx } from '../services/context';
import { ownerClaudeAccounts, saveClaudeAccount } from '../services/claudeAccounts';

/**
 * The owner's Claude account bar (RT-0551, ADR 0090), mounted from src/index.ts at /api/owner/claude-accounts ahead of
 * the people API. It does its own origin check and sign-in like that API; the service refuses every role but the owner.
 */

type App = { Bindings: Env; Variables: { actor: Actor } };
export const claudeAccounts = new Hono<App>();
const NO_STORE = { 'Cache-Control': 'no-store' };

claudeAccounts.use('*', async (c, next) => {
  // Writes must come from our own pages: the session cookie alone must not let another site act for the owner.
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const origin = c.req.header('Origin');
    if (origin && origin !== new URL(c.req.url).origin) throw new AppError(403, 'BAD_ORIGIN', 'Nguồn yêu cầu không hợp lệ.');
  }
  c.set('actor', await webActor(c.env, c.req.raw));
  await next();
});

const ctxOf = (c: { env: Env; get: (key: 'actor') => Actor; executionCtx: { waitUntil: (work: Promise<unknown>) => void } }): Ctx => ({
  env: c.env, actor: c.get('actor'), defer: (work) => c.executionCtx.waitUntil(work),
});

claudeAccounts.get('/', async (c) => c.json(await ownerClaudeAccounts(ctxOf(c)), 200, NO_STORE));
claudeAccounts.patch('/:account', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    body = null; // refused just below, like a body that is not an object
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Nội dung gửi lên không phải JSON hợp lệ.');
  return c.json(await saveClaudeAccount(ctxOf(c), c.req.param('account'), body as Record<string, unknown>), 200, NO_STORE);
});
