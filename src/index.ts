import { Hono } from 'hono';
import { AppError, safeEqual, type Env } from './env';
import { partnerName } from './deployment';
import { api } from './routes/api';
import { servePublicSyncFile, syncApi } from './routes/sync';
import { docRead } from './routes/docRead';
import { handleInteraction } from './discord/interactions';
import { handleInspect } from './mcp/inspect';
import { AGENT, handleMcp } from './mcp/server';
import { handleCloudMcp } from './mcp/cloud';
import { handleOpsProxy, selfAware, transportFor } from './mcp/opsProxy';
import { handlePartnerMcp } from './mcp/partner';
import { mcpAccessGate } from './mcpAccess';
import { handleDispatch } from './mcp/dispatch';
import { handleRoadmapSync } from './routes/roadmapSync';
import { ingestSessionUsage } from './services/sessionUsage';
import { ingestCloudAiUsage } from './services/cloudAiUsage';
import { runCloudCost } from './services/cloudCost';
import { accountIdOf, accountOfToken } from './services/accountLanes';
import { noteSeen } from './services/accountSilence';
import { ingestClaudeLimits } from './services/claudeAccounts';
import { claudeAccounts } from './routes/claudeAccounts';
import { ownerAnswer } from './routes/ownerAnswer';
import { runScheduled } from './services/ops';
import { openSignedFile } from './services/fileLinks';
import { receiveUpload } from './services/uploadLinks';
import { receiveAlert } from './services/alertHooks';
import { consumeEvents, publishEvent } from './services/eventBus';
import { kitAsShell, readKitWithKey } from './services/kitKeys';
import { correlationMiddleware, withRequestId } from './services/correlation';
import { sloMiddleware } from './services/slo';
import { accessEmail, userActor } from './auth';
import { authorize, discovery, jwks, token as oidcToken, userinfo } from './oidc';
import { consolesOf } from './services/accessPeople';
import { LOGIN_DAYS, DEVICE_DAYS, clearedCookie, createSession, endSession, redeemDeviceLink, sessionCookie, sessionRef } from './sessions';
import { ingestDeployEvidence } from './services/evidenceDeploy';
import { fileCanaryIncident } from './services/canaryIncident';
import { ingestCompat } from './services/compatIngest';
import { filePerfBreach } from './services/perfBreach';
import { evidenceKeys } from './services/evidenceBundle';
import { loadLatestAudit } from './services/aiAudit';
import { renderTransparencyPage, TRANSPARENCY_CSP } from './services/aiTransparency';
import { reportError, withSentryWhenConfigured } from './observability/sentry';
import { withResilientDb } from './d1Retry';
import { useDecisionCards } from './services/decisions';
import { useOwnerPinger } from './services/ownerEscalation';
import { discordDecisionCards, pingOwner, postDecisionDigest } from './discord/decisionPost';
import { decisionCardsEnabled } from './discord/api';
import { useSelfConsole } from './services/opsTransport';
import { bi, escapeHtml, serverPage } from './serverPage';

// Composition root: decision asks (RT-0864) post their cards, and owner waits are re-pinged, through the Discord adapter.
useDecisionCards(discordDecisionCards);
useOwnerPinger(pingOwner);
// A channel pointing at the hub's own console (request-tracking) is served in-process by the accept check, ops agent and library (RT-1512).
useSelfConsole(serveInspect);

/**
 * The inspection console behind its Bearer. The hub's own in-process calls (/mcp/ops/request-tracking, ADR 0111) reach it
 * here directly: they never cross Cloudflare, so they carry no Access JWT and must not meet the service-token gate.
 */
function serveInspect(env: Env, request: Request): Promise<Response> | Response {
  if (!bearer(request, env.RT_INSPECT_TOKEN)) return Response.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, { status: 401 });
  return handleInspect(env, request);
}

const app = new Hono<{ Bindings: Env }>();

app.use('*', correlationMiddleware);
app.use('*', sloMiddleware);

function bearer(request: Request, secret: string | undefined): boolean {
  const header = request.headers.get('Authorization') ?? '';
  return Boolean(secret) && header.startsWith('Bearer ') && safeEqual(header.slice(7), secret!);
}

app.onError((error, c) => {
  if (error instanceof AppError) {
    return c.json({ code: error.code, message: error.message, fields: error.fields }, error.status as 400);
  }
  console.error(JSON.stringify({
    event: 'unhandled_error', path: new URL(c.req.url).pathname, method: c.req.method,
    error: String(error), stack: error instanceof Error ? error.stack : undefined,
  }));
  reportError(c.env, error);
  return c.json({ code: 'INTERNAL', message: 'Lỗi hệ thống. Vui lòng thử lại; nếu còn lỗi hãy báo chủ dự án.' }, 500);
});

// RT-0525: public AI transparency page, no session. A failing audit read still answers 200 with the "unreadable" variant.
app.on(['GET', 'HEAD'], '/ai-transparency', async (c) => {
  let audit = null;
  let unreadable = false;
  try {
    audit = await loadLatestAudit(c.env);
  } catch (error) {
    unreadable = true;
    console.error(JSON.stringify({ event: 'ai_transparency_audit_unreadable', error: String(error) }));
  }
  return new Response(c.req.method === 'HEAD' ? null : renderTransparencyPage(c.env, audit, { unreadable }), {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Content-Security-Policy': TRANSPARENCY_CSP },
  });
});

app.get('/healthz', async (c) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      c.env.DB.prepare('SELECT 1').first(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('D1 timeout')), 2000); }),
    ]);
    return c.json({ ok: true, d1: 'ok' });
  } catch (error) {
    console.error(JSON.stringify({ event: 'healthz_d1_failed', error: String(error) }));
    return c.json({ ok: false, d1: 'error' }, 503);
  } finally {
    clearTimeout(timer);
  }
});

// Machine doors; each one authenticates on its own.
app.post('/discord/interactions', (c) => handleInteraction(c.env, c.req.raw, (work) => c.executionCtx.waitUntil(work)));

// A request's picture for readers that can't sign in (old Discord cards still link here): the signature is the authorisation.
app.get('/f/:id/:sig', (c) => openSignedFile(c.env, c.req.param('id'), c.req.param('sig')));

// An agent session's proof of work (screenshots): a signed, short-lived link from the MCP tool upload_link is the authorisation.
app.post('/f/up/:id/:exp/:sig', async (c) => c.json(await receiveUpload(
  { env: c.env, actor: AGENT, defer: (work) => c.executionCtx.waitUntil(work) },
  Number(c.req.param('id')), Number(c.req.param('exp')), c.req.param('sig'), c.req.raw,
), 201));

app.all('/mcp', async (c) => {
  const blocked = await mcpAccessGate(c.env, c.req.raw, 'mcp');
  if (blocked) return blocked;
  if (!bearer(c.req.raw, c.env.RT_MCP_TOKEN)) return c.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, 401);
  return handleMcp(c.env, c.req.raw, (work) => c.executionCtx.waitUntil(work));
});

// A Claude cloud session's door (RT-0253, ADR 0044): its bearer is a pass for one request, checked in handleCloudMcp.
app.all('/mcp/cloud', async (c) => (await mcpAccessGate(c.env, c.req.raw, 'cloud')) ?? handleCloudMcp(c.env, c.req.raw, (work) => c.executionCtx.waitUntil(work)));
// A project's ops console through the hub (RT-0594): cloud pass of that project's request, or the iMac key; checked in handleOpsProxy.
app.all('/mcp/ops/:project', (c) => handleOpsProxy(c.env, c.req.raw, c.req.param('project'), (work) => c.executionCtx.waitUntil(work), {
  // A channel on the hub's own host is served in-process (a Worker fetching its own hostname gets 522).
  transport: (env, projectId) => selfAware(transportFor(env, projectId), new URL(c.req.url).host, (request) => serveInspect(env, request)),
}));
// A partner organisation's own AI agent (RT-0523, ADR 0085): a partner agent key of one organisation, checked in handlePartnerMcp.
app.all('/mcp/partner', async (c) => (await mcpAccessGate(c.env, c.req.raw, 'partner')) ?? handlePartnerMcp(c.env, c.req.raw, (work) => c.executionCtx.waitUntil(work)));
// A product's operational alerts (RT-0269): the key in the path is the authorisation; Discord-shaped or plain JSON body (RT-0484).
app.post('/hooks/alerts/:project/:key', async (c) => {
  const outcome = await receiveAlert(c.env, c.req.param('project'), c.req.param('key'), await c.req.text(), (work) => c.executionCtx.waitUntil(work));
  // A new incident is pushed to dispatch at once (RT-0522); the product's 204 never waits on it.
  const id = outcome.created && outcome.request ? Number(outcome.request.replace(/^RT-/, '')) : 0;
  if (id > 0) c.executionCtx.waitUntil(publishEvent(c.env, 'incident', id, new Date().toISOString()));
  return c.body(null, 204);
});
// A shared cloud environment's key source (RT-0479): a kit key opens one project's kit as a shell env file.
app.get('/cloud/kit', async (c) => {
  const auth = c.req.header('authorization') ?? '';
  try {
    const kit = await readKitWithKey(c.env, auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
    return c.text(kitAsShell(kit.project_id, kit.secrets), 200, { 'cache-control': 'no-store' });
  } catch (error) {
    if (error instanceof AppError && error.status === 401) return c.json({ code: 'UNAUTHENTICATED', message: error.message }, 401);
    throw error;
  }
});
app.all('/mcp/dispatch', (c) => handleDispatch(c.env, c.req.raw, (work) => c.executionCtx.waitUntil(work)));
// The roadmap artifact's cloud writer (RT-0567): reads the document and reports its write, dispatch token as bearer.
app.all('/cloud/roadmap', (c) => handleRoadmapSync(c.env, c.req.raw, false));
app.all('/cloud/roadmap/ack', (c) => handleRoadmapSync(c.env, c.req.raw, true));

// Read-only console for the hub's own AI assistants (RT-0180): its own key, two read tools, nothing that writes.
app.all('/mcp/inspect', async (c) => (await mcpAccessGate(c.env, c.req.raw, 'inspect')) ?? serveInspect(c.env, c.req.raw));

// Manual refresh of the hub's own Fly cloud measurement (same work the 8-hour cron does; already stored windows are kept).
app.post('/api/ingest/cost-refresh', async (c) => {
  if (!bearer(c.req.raw, c.env.RT_INGEST_TOKEN)) return c.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, 401);
  await c.env.DB.prepare("DELETE FROM settings WHERE key = 'cloud_cost_slot'").run();
  return c.json(await runCloudCost(c.env, Date.now()));
});
// AI used by coding sessions, measured from Claude Code transcripts (RT-0391, ADR 0066); same bearer as the statement.
app.post('/api/ingest/ai-usage', async (c) => {
  if (!bearer(c.req.raw, c.env.RT_INGEST_TOKEN)) return c.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, 401);
  return c.json(await ingestSessionUsage(c.env, await c.req.json()));
});
// A cloud lead session's own AI (RT-0605, ADR 0095): its dispatch token is the bearer and names the machine (cloud-a1/a2).
app.post('/api/ingest/cloud-ai-usage', async (c) => {
  const account = accountOfToken(c.env, /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? '');
  if (!account) return c.json({ code: 'UNAUTHENTICATED', message: 'Dispatch token invalid.' }, 401);
  return c.json(await ingestCloudAiUsage(c.env, account, await c.req.json().catch(() => null)));
});

// A machine's 5-hour / 7-day reading of one Claude account for the owner's account bar (RT-0551, ADR 0090); same bearer.
// A cloud session (RT-0699) may push its own account's reading with its dispatch token: the account and machine
// (cloud-a<N>) come from the token, never from the body.
app.post('/api/ingest/claude-limits', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (bearer(c.req.raw, c.env.RT_INGEST_TOKEN)) return c.json(await ingestClaudeLimits(c.env, body));
  const account = accountOfToken(c.env, /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? '');
  if (!account) return c.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, 401);
  const id = accountIdOf(account);
  await noteSeen(c.env, account, Date.now()); // RT-1332: a session pushing its reading is alive (the measure probe's only call)
  return c.json(await ingestClaudeLimits(c.env, { ...(body && typeof body === 'object' ? body : {}), account: id, machine: `cloud-a${id}` }));
});

// Deploy provenance + SBOM from scripts/deploy.mjs (RT-0517, ADR 0075): the hub signs and links it; same bearer.
app.post('/api/ingest/deploy-evidence', async (c) => {
  if (!bearer(c.req.raw, c.env.RT_INGEST_TOKEN)) return c.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, 401);
  return c.json(await ingestDeployEvidence(c.env, await c.req.json()));
});
// scripts/canary.mjs reports a bad deploy it rolled back (RT-1175, ADR 0142): one urgent incident per bad version; same bearer.
app.post('/api/ingest/canary-rollback', async (c) => {
  if (!bearer(c.req.raw, c.env.RT_INGEST_TOKEN)) return c.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, 401);
  return c.json(await fileCanaryIncident(c.env, await c.req.json().catch(() => null)));
});
// scripts/perf-gate.mjs reports a release blocked by the performance budget (RT-1172): one RT per (project, version); same bearer.
app.post('/api/ingest/perf-breach', async (c) => {
  if (!bearer(c.req.raw, c.env.RT_INGEST_TOKEN)) return c.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, 401);
  return c.json(await filePerfBreach(c.env, await c.req.json().catch(() => null)));
});
// scripts/pms-compat-nightly.mjs posts the nightly compat report of the project COMPAT_PROJECT names (RT-1136); same bearer.
app.post('/api/ingest/compat-report', async (c) => {
  if (!bearer(c.req.raw, c.env.RT_INGEST_TOKEN)) return c.json({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' }, 401);
  return c.json(await ingestCompat(c.env, (work) => c.executionCtx.waitUntil(work), await c.req.json().catch(() => null)));
});
// Public keys that sign evidence bundles, so anyone can check one offline (cosign, in-toto, scripts/verify-evidence.mjs).
app.get('/.well-known/rt-evidence-keys.json', async (c) => c.json(await evidenceKeys(c.env), 200, { 'Cache-Control': 'public, max-age=300' }));

// People doors (ADR 0003). Only /login sits behind Cloudflare Access; it trades the Access identity for the
// Worker's own 30-day session. /device/<code> trades a one-time link for a one-year session.
/**
 * Where to land after signing in: only a plain path of this site (an e-mail link to a request), never another host, or
 * the OIDC authorize step a console sign-in is waiting on (RT-0255; authorize checks its own parameters again).
 */
export const safeNext = (next: string | undefined): string => {
  if (next && next.startsWith('/oidc/authorize?') && next.length <= 8192 && /^[\x21-\x7e]+$/.test(next)) return next;
  return next && /^\/[A-Za-z0-9/_-]{0,80}$/.test(next) && !next.startsWith('//') ? next : '/';
};
const enter = (cookie: string, next?: string): Response =>
  new Response(null, { status: 302, headers: { Location: safeNext(next), 'Set-Cookie': cookie, 'Cache-Control': 'no-store' } });

app.get('/login', async (c) => {
  const email = await accessEmail(c.env, c.req.raw);
  try {
    await userActor(c.env, email);
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_INVITED') return serverPage(
      { en: 'No access yet', vi: 'Chưa được cấp quyền' },
      bi({ en: `The account ${escapeHtml(email)} has no access yet. Ask the project owner to add it.`, vi: escapeHtml(error.message) }),
      403,
    );
    throw error;
  }
  return enter(sessionCookie(await createSession(c.env, email, 'login', (c.req.header('User-Agent') ?? '').slice(0, 80)), LOGIN_DAYS), c.req.query('next'));
});

app.get('/device/:code', async (c) => {
  const link = await redeemDeviceLink(c.env, c.req.param('code'));
  if (!link) return serverPage(
    { en: 'This link no longer works', vi: 'Link không còn dùng được' },
    bi({ en: 'A remember-this-device link works once and expires after 24 hours. Ask an administrator for a new one.', vi: 'Link ghi nhớ thiết bị chỉ dùng một lần và hết hạn sau 24 giờ. Hãy xin link mới từ quản trị viên.' }),
    410,
  );
  return enter(sessionCookie(link.token, DEVICE_DAYS), link.next || undefined);
});

// The hub as OIDC provider for the consoles' Cloudflare Access apps (RT-0255, ADR 0047).
app.get('/.well-known/openid-configuration', (c) => discovery(c.env));
app.get('/oidc/jwks', (c) => jwks(c.env));
app.get('/oidc/authorize', async (c) => {
  const outcome = await authorize(c.env, c.req.raw);
  if ('error' in outcome) return serverPage({ en: 'Could not sign in', vi: 'Không đăng nhập được' }, escapeHtml(outcome.error), 400);
  return new Response(null, { status: 302, headers: { Location: outcome.redirect, 'Cache-Control': 'no-store' } });
});
app.post('/oidc/token', (c) => oidcToken(c.env, c.req.raw));
app.on(['GET', 'POST'], '/oidc/userinfo', (c) => userinfo(c.env, c.req.raw));

// Where a trust link lands (RT-0255): the consoles this person may open, each only its host.
app.get('/consoles', async (c) => {
  const session = await sessionRef(c.env, c.req.raw);
  if (!session || session.scopeRequestId !== null) return new Response(null, { status: 302, headers: { Location: '/login?next=/consoles', 'Cache-Control': 'no-store' } });
  const consoles = await consolesOf(c.env, session.email);
  const items = consoles.map((x) =>
    `<li style="margin:10px 0"><a style="color:#FFC46B;font-size:18px" href="${escapeHtml(x.url)}">${escapeHtml(x.url.replace(/^https:\/\//, ''))}</a>` +
    `<div style="color:#A9A2CC;font-size:14px">${escapeHtml(x.name)}</div></li>`).join('');
  const who = escapeHtml(session.email);
  const body = consoles.length
    ? bi({ en: `This device is trusted for ${who}. Open a console:`, vi: `Máy này đã được tin cậy cho ${who}. Mở bảng quản trị:` }) +
      `</p><ul style="list-style:none;padding:0;text-align:left">${items}</ul><p style="color:#A9A2CC">` +
      bi({ en: 'Next time just type the console address.', vi: 'Lần sau chỉ cần gõ địa chỉ bảng quản trị.' })
    : bi({
      en: `This device is trusted for ${who}, but the e-mail has no console yet. Ask an administrator for access.`,
      vi: `Máy này đã được tin cậy cho ${who}, nhưng e-mail chưa được cấp bảng quản trị nào. Nhờ quản trị viên cấp quyền.`,
    });
  const partnerEn = partnerName(c.env, 'en');
  return serverPage({ en: `${partnerEn.charAt(0).toUpperCase()}${partnerEn.slice(1)} consoles`, vi: `Bảng quản trị ${partnerName(c.env)}` }, body, 200);
});

app.get('/logout', async (c) => {
  await endSession(c.env, c.req.raw);
  // Also ends the Cloudflare Access session, so the next /login asks for a fresh code.
  return new Response(null, { status: 302, headers: { Location: `https://${c.env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/logout`, 'Set-Cookie': clearedCookie(), 'Cache-Control': 'no-store' } });
});

// Machine sync (ADR 0038): device doors authenticate with their own bearer, so they sit ahead of the people API.
app.route('/api/sync', syncApi);
app.get('/sync/:name', (c) => servePublicSyncFile(c.env, c.req.param('name')));
app.route('/api/owner/claude-accounts', claudeAccounts);
// Document-reading gateway (RT-1684): bearer project key, no session; ahead of the people API.
app.route('/api/ai', docRead);
app.route('/api', api);
// One-tap owner answer links (F3, RT-1537): the signed token is the authorisation; off unless orca_f3_enabled.
app.route('/a', ownerAnswer);
app.all('/api/*', (c) => c.json({ code: 'NOT_FOUND', message: 'Không có đường dẫn này.' }, 404));

// Every entry point retries the D1 statements an export or a lost connection refused (RT-1210, src/d1Retry.ts).
const handler = {
  fetch: (request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> => app.fetch(request, withResilientDb(env), ctx),
  // Every 5 minutes: is the watcher still checking in, and is the morning digest due.
  scheduled: (_event: ScheduledController, env: Env, ctx: ExecutionContext): void => { ctx.waitUntil(withRequestId(`cron-${new Date().toISOString()}`, () => runScheduled(withResilientDb(env), { enabled: decisionCardsEnabled, post: postDecisionDigest }))); },
  // Event-driven dispatch (RT-0522, ADR 0097): approvals, answers and new incidents from the `rt-events` queue.
  queue: (batch: MessageBatch<unknown>, env: Env): Promise<void> => withRequestId(`queue-${new Date().toISOString()}`, () => consumeEvents(batch, withResilientDb(env))),
} satisfies ExportedHandler<Env>;
// Sentry error tracking (RT-0679, ADR 0105) only with the SENTRY_DSN secret; without it this is the plain handler.
export default withSentryWhenConfigured(handler);
export { app };
// Durable Object of the live updates (RT-0366, ADR 0062), bound as LIVE.
export { LiveHub } from './live/hub';
// Durable Object that serialises dispatch steps and holds waiting sessions (RT-0522, ADR 0097), bound as DISPATCH.
export { DispatchCoordinator } from './services/dispatchCoordinator';
export { HubCodeDrive } from './services/hubCodeDriveFlow';
