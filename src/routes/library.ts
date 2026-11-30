import { Hono } from 'hono';
import { invalid, type Actor, type Env } from '../env';
import { sessionRef } from '../sessions';
import type { Ctx } from '../services/context';
import { libraryAccounts, libraryOverview, libraryTenants, listLibrary } from '../services/library';
import { listLibraryAudit, runAccountAction } from '../services/libraryActions';
import { onboardingList, onboardingSchema, onboardingState, runOnboardingStep } from '../services/libraryOnboarding';
import { listSessionPeople, revokeSessions } from '../services/accessSessions';
import { accessPersonDetail, listAccessPeople } from '../services/accessPeople';
import { makeTrustLink } from '../services/trustLinks';
import { sendStepUpCode, stepUpState, verifyStepUpCode } from '../services/stepup';
import { passkeyAuthOptions, passkeyAuthVerify, passkeyRegisterOptions, passkeyRegisterVerify } from '../services/stepupPasskey';

/** Project library and step-up (ADR 0039). Mounted under /api, so the actor and the origin check are already done. */

type App = { Bindings: Env; Variables: { actor: Actor } };
export const library = new Hono<App>();

type C = { env: Env; get: (key: 'actor') => Actor; executionCtx: { waitUntil: (work: Promise<unknown>) => void }; req: { raw: Request } };

const ctxOf = (c: C): Ctx => ({ env: c.env, actor: c.get('actor'), defer: (work) => c.executionCtx.waitUntil(work) });
/** The session the step-up is bound to (null in dev without a cookie: step-up is then refused). */
const sessionOf = async (c: C): Promise<number | null> => (await sessionRef(c.env, c.req.raw))?.id ?? null;
const NO_STORE = { 'Cache-Control': 'no-store' };

async function body(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json();
    if (value && typeof value === 'object') return value as Record<string, unknown>;
  } catch {
    // Falls through to the same error as a non-object body.
  }
  throw invalid('Nội dung gửi lên không phải JSON hợp lệ.');
}

library.get('/', async (c) => c.json(await listLibrary(ctxOf(c))));
library.get('/audit', async (c) => c.json(await listLibraryAudit(ctxOf(c), c.req.query('project') || undefined)));

// Cắt phiên (ADR 0040): sign a person out of every Access-protected console.
library.get('/sessions', async (c) => c.json(await listSessionPeople(ctxOf(c)), 200, NO_STORE));
// Zero-trust accounts (RT-0228): trust links, consoles, devices and sessions of the organisation's people.
library.get('/people', async (c) => c.json(await listAccessPeople(ctxOf(c)), 200, NO_STORE));
library.get('/people/:email', async (c) => c.json(await accessPersonDetail(ctxOf(c), c.req.param('email')), 200, NO_STORE));
library.post('/people/trust-link', async (c) =>
  c.json(await makeTrustLink(ctxOf(c), await sessionOf(c), await body(c), c.req.header('CF-Connecting-IP') ?? ''), 200, NO_STORE));
library.post('/sessions/revoke', async (c) =>
  c.json(await revokeSessions(ctxOf(c), await sessionOf(c), await body(c), c.req.header('CF-Connecting-IP') ?? ''), 200, NO_STORE));

library.get('/stepup', async (c) => c.json(await stepUpState(ctxOf(c), await sessionOf(c)), 200, NO_STORE));
library.post('/stepup/code', async (c) => c.json(await sendStepUpCode(ctxOf(c), await sessionOf(c)), 200, NO_STORE));
library.post('/stepup/code/verify', async (c) =>
  c.json(await verifyStepUpCode(ctxOf(c), await sessionOf(c), (await body(c)).code), 200, NO_STORE));
library.post('/stepup/passkey/register/options', async (c) => c.json(await passkeyRegisterOptions(ctxOf(c), await sessionOf(c)), 200, NO_STORE));
library.post('/stepup/passkey/register', async (c) =>
  c.json(await passkeyRegisterVerify(ctxOf(c), await sessionOf(c), await body(c)), 200, NO_STORE));
library.post('/stepup/passkey/options', async (c) => c.json(await passkeyAuthOptions(ctxOf(c), await sessionOf(c)), 200, NO_STORE));
library.post('/stepup/passkey', async (c) =>
  c.json(await passkeyAuthVerify(ctxOf(c), await sessionOf(c), await body(c)), 200, NO_STORE));

library.get('/:project/overview', async (c) => c.json(await libraryOverview(ctxOf(c), c.req.param('project'))));
library.get('/:project/tenants', async (c) =>
  c.json(await libraryTenants(ctxOf(c), c.req.param('project'), { query: c.req.query('query'), cursor: c.req.query('cursor') })));
library.get('/:project/accounts', async (c) =>
  c.json(await libraryAccounts(ctxOf(c), c.req.param('project'), { scope: c.req.query('scope'), tenant_id: c.req.query('tenant_id') })));

// The answer may carry a temporary password: shown once, never cached, never stored or logged.
library.post('/:project/actions', async (c) => {
  const ip = c.req.header('CF-Connecting-IP') ?? '';
  const result = await runAccountAction(ctxOf(c), c.req.param('project'), await sessionOf(c), await body(c), ip);
  return c.json(result, 200, { ...NO_STORE, Pragma: 'no-cache' });
});

// Step-by-step customer onboarding (ADR 0042). Drafts hold customer data: never cached.
library.get('/:project/onboarding/schema', async (c) => c.json(await onboardingSchema(ctxOf(c), c.req.param('project')), 200, NO_STORE));
library.get('/:project/onboarding', async (c) => c.json(await onboardingList(ctxOf(c), c.req.param('project')), 200, NO_STORE));
library.get('/:project/onboarding/:id', async (c) =>
  c.json(await onboardingState(ctxOf(c), c.req.param('project'), c.req.param('id')), 200, NO_STORE));
// The answer of "finish" may carry the first admin's temporary password: shown once, never cached.
library.post('/:project/onboarding', async (c) => {
  const ip = c.req.header('CF-Connecting-IP') ?? '';
  const result = await runOnboardingStep(ctxOf(c), c.req.param('project'), await sessionOf(c), await body(c), ip);
  return c.json(result, 200, { ...NO_STORE, Pragma: 'no-cache' });
});
