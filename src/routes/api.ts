import { Hono } from 'hono';
import { markAlertsSeen, openAlertIds, unseenAlerts } from '../services/ownerAlerts';
import { aiMetrics } from '../services/aiusage';
import { autonomyMetrics, recentFlow } from '../services/autonomyMetrics';
import { lastSimulation, runSimulation, sloReport } from '../services/projectSlo';
import { aiGrowth } from '../services/aiGrowth';
import { readGrowthConfig } from '../services/demoGrowthConfig';
import { getDemoScorecards } from '../services/demoScoreRun';
import { lessonBook } from '../services/lessons';
import { performanceReport } from '../services/performance';
import { AppError, forbidden, invalid, type Actor, type Env } from '../env';
import { ACTIONS, parseRequestCode, type Action } from '../shared';
import { webActor } from '../auth';
import { canSeeBilling, costOrg, isStaff, scopedOrg, type Ctx } from '../services/context';
import { modelRouterReport } from '../services/modelRouterRun';
import { listAcceptanceBlockers } from '../services/acceptBlockers';
import { listOrgs, orgOf, saveOrg } from '../services/orgs';
import { setUnblocker } from '../services/unblocker';
import { SEARCH_TERMS, countRequests, createRequest, getRequest, listRequests, listRequestsPage, loadRow, setRequiresImac, updateContent, updateDelivery, updatePriority } from '../services/requests';
import { liveStub } from '../live/hub';
import { relayLiveStream } from '../live/relay';
import { getBundle, getBundleSbom } from '../services/evidenceBundle';
import { act, addComment, answerOption, answerText, passAudit } from '../services/workflow';
import { canManageMonthInvoices, emailInvoice, invoiceHtml, issueMonthInvoice, listInvoices } from '../services/invoices';
import { addTask, getCostMonth, listCostMonths, logWork, updateTask } from '../services/work';
import { acceptForm } from '../services/acceptForm';
import { overrideAcceptRow } from '../services/acceptReview';
import { acceptQueue, bulkAccept } from '../services/bulkAccept';
import { ALLOWED_EXTENSIONS, MAX_FILE_BYTES, deleteAttachment, openAttachment, uploadAttachment } from '../services/files';
import { ELEMENT_BODY_MAX_BYTES, elementHosts, storeElementEvidence, type ElementCapture } from '../services/elementEvidence';
import { chatConfirm, chatTurn, getChatSession } from '../services/chatIntake';
import { transcribe } from '../services/transcribe';
import { tenantOptions } from '../services/projectTenants';
import { mergeInto } from '../services/merge';
import { reportInvestigation } from '../services/investigation';
import { loadForecast } from '../services/forecast';
import { editToday, refreshToday, todayView } from '../services/todayBox';
import { parseSearch } from '../services/searchWords';
import { searchRequests } from '../services/requestSearch';
import { requestAssist } from '../services/requestAssist';
import { ANALYZE_EXTENSIONS } from '../services/chatFiles';
import { listProjects, listUsers, saveProject, saveUser } from '../services/admin';
import { getApprovalPolicy, saveApprovalPolicy } from '../services/approvalPolicy';
import { recheckAcceptance } from '../services/acceptCheck';
import { anthropicOpsClient } from '../ai/opsAgent';
import { listDevices, ownerDeviceLink, revokeDevice } from '../sessions';
import { clientIp } from '../services/sync';
import { clearRecovery, createEnrolCode, decideDevice, listSyncDevices } from '../services/syncDevices';
import { roadmapView } from '../services/roadmap';
import { listWeeklyReports, recentValues } from '../services/weeklyReport';
import { listScorecards } from '../services/dispatchScorecard';
import { activeExperiments, recentExperiments, tuningLog } from '../services/tuningExperiments';
import { closePrivacyRequest, exportResponse, listPrivacyRequests, myData, requestDeletion } from '../services/privacy';
import { library } from './library';
import { goals } from './goals';
import { diffNotes } from './diffNotes';
import { deleteView, listViews, saveView } from '../services/savedViews';
import { clientErrorReport } from '../services/clientErrors';
import { getCustomer, linkCustomerTenant, listCustomers, saveCustomer } from '../services/customers';
import { enrichCustomer } from '../services/customerEnrich';
import { configuredVapidKeys, sendTestPush, subscribe, unsubscribe } from '../services/webPush';

type App = { Bindings: Env; Variables: { actor: Actor } };
export const api = new Hono<App>();

api.use('*', async (c, next) => {
  // Writes must come from our own pages: the session cookie alone must not let another site act for the user.
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const origin = c.req.header('Origin');
    if (origin && origin !== new URL(c.req.url).origin) throw new AppError(403, 'BAD_ORIGIN', 'Nguồn yêu cầu không hợp lệ.');
  }
  const actor = await webActor(c.env, c.req.raw);
  if (actor.scope !== undefined) await guardCapture(c.env, actor.scope, c.req.method, new URL(c.req.url).pathname, actor.scopePages === true, actor.scopeLibrary === true, actor.scopeViews === true);
  c.set('actor', actor);
  await next();
});

/**
 * A capture session (RT-0193) only reads what the page of its one request needs: who am I, the project names of that
 * organisation, the request itself and its own files, plus one chat turn and its transcription (RT-0401, RT-0282).
 * A page-shot session (RT-0284) also reads the request list and a project's customer list, for the form and list
 * pages. Every other door, and every write, is refused.
 */
/** Library reads a library shot may make: index, audit, people and sessions lists, step-up state, a project's tabs. */
const LIBRARY_READS = [
  /^\/library$/, /^\/library\/(audit|people|sessions|stepup)$/,
  /^\/library\/[a-z0-9][a-z0-9_-]{0,63}\/(overview|tenants|accounts|onboarding|onboarding\/schema)$/,
];

async function guardCapture(env: Env, scope: number, method: string, path: string, pages: boolean, library = false, views = false): Promise<void> {
  const refused = new AppError(403, 'CAPTURE_SCOPE', 'Phiên chụp ảnh chỉ được xem đúng yêu cầu của nó.');
  const rest = path.replace(/^\/api/, '');
  // The chat page's one turn stores only the test account's own conversation (RT-0401): the acceptance check runs it,
  // and its microphone's transcription stores nothing (RT-0282). /chat/confirm (creates requests) and
  // GET /chat/sessions/:id (could read other people's conversations) stay refused.
  if (method === 'POST' && (rest === '/chat/turn' || rest === '/intake/transcribe')) return;
  // The saved-view check (RT-0399) saves and deletes views of the test account itself; the service scopes both by user.
  if (views && ((method === 'POST' && rest === '/me/views') || (method === 'DELETE' && /^\/me\/views\/\d+$/.test(rest)))) return;
  if (method !== 'GET' && method !== 'HEAD') throw refused;
  if (rest === '/me' || rest === '/projects' || rest === `/requests/${scope}`) return;
  // The list page reads its counts, its saved views (read-only here) and pages of requests (RT-0366 L3).
  if (pages && (rest === '/requests' || rest === '/requests/counts' || rest === '/me/views' || /^\/projects\/[^/]+\/tenants$/.test(rest))) return;
  // The list page's "Hôm nay" box (RT-0518 A2): read only for a capture session (no model call, nothing saved).
  if (pages && rest === '/today') return;
  // The customer registry page (RT-0321): business facts only, read under the session's own organisation filter.
  if (pages && (rest === '/customers' || /^\/customers\/[a-z0-9-]{2,60}$/.test(rest))) return;
  // A library shot (RT-0228) reads the library pages an organisation admin opens; every action and the step-up stay refused.
  if (library && LIBRARY_READS.some((re) => re.test(rest))) return;
  // An evidence bundle (RT-0517) linked to the session's request, with its SBOM.
  const bundle = /^\/evidence\/([0-9a-f-]{36})(?:\/sbom)?$/.exec(rest);
  if (bundle) {
    const linked = await env.DB.prepare('SELECT 1 AS ok FROM evidence_links WHERE bundle_id = ? AND request_id = ?').bind(bundle[1], scope).first();
    if (linked) return;
  }
  const file = /^\/attachments\/([0-9a-f-]{36})$/.exec(rest);
  if (file) {
    const row = await env.DB.prepare('SELECT request_id FROM attachments WHERE id = ?').bind(file[1]).first<{ request_id: number | null }>();
    if (row?.request_id === scope) return;
  }
  throw refused;
}

const ctxOf = (c: { env: Env; get: (key: 'actor') => Actor; executionCtx: { waitUntil: (work: Promise<unknown>) => void } }): Ctx => ({
  env: c.env, actor: c.get('actor'), defer: (work) => c.executionCtx.waitUntil(work),
});

const idOf = (value: string): number => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw invalid('Mã yêu cầu không hợp lệ.');
  return id;
};

async function json(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    if (body && typeof body === 'object') return body as Record<string, unknown>;
  } catch {
    // Falls through to the same error as a non-object body.
  }
  throw invalid('Nội dung gửi lên không phải JSON hợp lệ.');
}

/** An empty body means "no fields"; a body that is there but is not a JSON object is a 400. */
async function optionalJson(c: { req: { text: () => Promise<string> } }): Promise<Record<string, unknown>> {
  const text = (await c.req.text()).trim();
  if (text === '') return {};
  return json({ req: { json: async () => JSON.parse(text) } });
}

/**
 * Live updates (RT-0366, ADR 0062): an SSE stream of "request changed" events for the list (no ?request) or one request.
 * The request must be visible to the actor; the hub then filters every event by the actor's organisation.
 */
api.get('/live', async (c) => {
  if (!c.env.LIVE) throw new AppError(503, 'LIVE_OFF', 'Cập nhật trực tiếp chưa bật.');
  const ctx = ctxOf(c);
  const raw = c.req.query('request');
  const params = new URLSearchParams({ org: scopedOrg(ctx) ?? '*' });
  if (raw !== undefined) {
    const id = idOf(raw);
    await loadRow(ctx, id);
    params.set('request', String(id));
  }
  const upstream = await liveStub(c.env.LIVE).fetch(`https://live/subscribe?${params}`);
  if (!upstream.ok || !upstream.body) throw new AppError(503, 'LIVE_DOWN', 'Cập nhật trực tiếp tạm thời không có.');
  // A hub restart drops the stream; the relay ends it cleanly and the page reconnects (RT-1210).
  return new Response(relayLiveStream(upstream.body), {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
  });
});

api.get('/me', async (c) => {
  const actor = c.get('actor');
  const ctx = ctxOf(c);
  return c.json({
    user: { email: actor.id, name: actor.name, role: actor.kind },
    org: await orgOf(ctx),
    orgs: await listOrgs(ctx),
    billing: canSeeBilling(ctx),
    upload: { max_bytes: MAX_FILE_BYTES, extensions: ALLOWED_EXTENSIONS, analyze_extensions: ANALYZE_EXTENSIONS },
  });
});

api.get('/me/data', async (c) => c.json(await myData(ctxOf(c)), 200, { 'Cache-Control': 'private, no-store' }));
api.get('/me/data/export', async (c) => {
  // A download must be started from our own page (or typed in the address bar), never embedded by another site.
  const site = c.req.header('Sec-Fetch-Site');
  if (site !== undefined && site !== 'same-origin' && site !== 'none') throw new AppError(403, 'BAD_ORIGIN', 'Nguồn yêu cầu không hợp lệ.');
  return exportResponse(ctxOf(c));
});
api.post('/me/data/deletion', async (c) => {
  const { request, created } = await requestDeletion(ctxOf(c), await optionalJson(c));
  return c.json({ request, created }, created ? 201 : 200);
});
// Device notifications (RT-0366 L4): the browser subscribes with the public VAPID key; the test push reaches only the caller.
api.get('/push/key', async (c) => c.json({ key: (await configuredVapidKeys(c.env))?.publicKey ?? null }));
api.post('/push/subscribe', async (c) => c.json(await subscribe(ctxOf(c), await json(c)), 201));
api.delete('/push/subscribe', async (c) => c.json(await unsubscribe(ctxOf(c), await json(c))));
api.post('/push/test', async (c) => c.json(await sendTestPush(ctxOf(c))));
// Owner alerts (RT-0866, ADR 0117): read-once toasts backed by a runbook; owners only (others get an empty list).
api.get('/owner-alerts/open', async (c) => c.json(await openAlertIds(ctxOf(c))));
api.get('/owner-alerts', async (c) => c.json(await unseenAlerts(ctxOf(c))));
api.post('/owner-alerts/seen', async (c) => c.json(await markAlertsSeen(ctxOf(c), ((await json(c)) as { ids?: unknown }).ids)));
api.get('/admin/privacy-requests', async (c) => c.json(await listPrivacyRequests(ctxOf(c))));
api.post('/admin/privacy-requests/:id/close', async (c) =>
  c.json(await closePrivacyRequest(ctxOf(c), idOf(c.req.param('id')), await optionalJson(c))));

api.get('/projects', async (c) => c.json(await listProjects(ctxOf(c), c.req.query('all') === '1')));
api.get('/projects/:id/tenants', async (c) => c.json(await tenantOptions(ctxOf(c), c.req.param('id')), 200, { 'Cache-Control': 'no-store' }));

api.get('/requests/counts', async (c) => c.json(await countRequests(ctxOf(c)), 200, { 'Cache-Control': 'private, no-store' }));
api.get('/requests', async (c) => {
  const status = c.req.query('status');
  const filter = {
    status: status ? status.split(',') : undefined,
    project: c.req.query('project') || undefined,
    org: c.req.query('org') || undefined,
    type: c.req.query('type') || undefined,
    q: c.req.query('q') || undefined,
    states: c.req.query('states')?.split(',').filter(Boolean),
    tenant: c.req.query('tenant') || undefined,
    // RT-0518 A4: filter by words and meaning search; the service validates and caps them.
    priority: c.req.query('priority') || undefined,
    updated_days: /^\d{1,3}$/.test(c.req.query('updated_days') ?? '') ? Number(c.req.query('updated_days')) : undefined,
    terms: c.req.query('terms')?.split('|').filter(Boolean).slice(0, SEARCH_TERMS),
  };
  const limit = c.req.query('limit');
  const cursor = c.req.query('cursor');
  // Without limit/cursor the plain array stays (MCP tools and older clients).
  if (limit === undefined && cursor === undefined) return c.json(await listRequests(ctxOf(c), filter));
  if (limit !== undefined && !/^\d{1,4}$/.test(limit)) throw invalid('Giới hạn trang không hợp lệ.');
  return c.json(await listRequestsPage(ctxOf(c), filter, { limit: limit === undefined ? undefined : Number(limit), cursor: cursor || undefined }));
});
api.get('/me/views', async (c) => c.json(await listViews(ctxOf(c)), 200, { 'Cache-Control': 'private, no-store' }));
api.post('/me/views', async (c) => c.json(await saveView(ctxOf(c), await json(c)), 201));
api.delete('/me/views/:id', async (c) => { await deleteView(ctxOf(c), idOf(c.req.param('id'))); return c.body(null, 204); });
api.post('/requests', async (c) => c.json(await createRequest(ctxOf(c), await json(c)), 201));
api.post('/intake/transcribe', async (c) => c.json(await transcribe(ctxOf(c), await c.req.arrayBuffer())));
// Chat intake (RT-0369, ADR 0063): a turn never acts; confirm runs one whitelisted action as the signed-in person.
// A turn is JSON { session_id, text } or multipart/form-data with the same fields plus repeated "file" (RT-1690).
api.post('/chat/turn', async (c) => {
  if (!/^multipart\/form-data/i.test(c.req.header('content-type') ?? '')) return c.json(await chatTurn(ctxOf(c), await json(c)));
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch (error) {
    console.warn(JSON.stringify({ event: 'chat_turn_form_unreadable', error: String(error) }));
    throw invalid('Không đọc được tệp gửi kèm. Hãy thử gửi lại.');
  }
  const field = (name: string): string | undefined => { const value = form.get(name); return typeof value === 'string' ? value : undefined; };
  return c.json(await chatTurn(ctxOf(c), { session_id: field('session_id') || undefined, text: field('text') ?? '', files: form.getAll('file') }));
});
api.post('/chat/confirm', async (c) => c.json(await chatConfirm(ctxOf(c), await json(c)), 201));
api.get('/chat/sessions/:id', async (c) =>
  c.json(await getChatSession(ctxOf(c), idOf(c.req.param('id'))), 200, { 'Cache-Control': 'private, no-store' }));
const TODAY_CLIENT = { timeoutMs: 20_000, maxRetries: 0 } as const;
const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;
// Assistant inside a request (RT-0518 A3): summary, question, draft reply; staff only, nothing is saved or posted.
api.post('/requests/:id/assist', async (c) =>
  c.json(await requestAssist(ctxOf(c), idOf(c.req.param('id')), await json(c), anthropicOpsClient(c.env, TODAY_CLIENT)), 200, NO_STORE));
api.get('/requests/:id', async (c) => c.json(await getRequest(ctxOf(c), idOf(c.req.param('id')))));
// Completion forecast (RT-0518): a range from the real cycle time of similar finished requests, no model call.
api.get('/requests/:id/forecast', async (c) => c.json(await loadForecast(ctxOf(c), idOf(c.req.param('id')))));
// Signed evidence bundles (RT-0517): the envelope with the server's check, and a deploy's CycloneDX SBOM.
api.get('/evidence/:id', async (c) => c.json(await getBundle(ctxOf(c), c.req.param('id'))));
api.get('/evidence/:id/sbom', async (c) => {
  const id = c.req.param('id');
  return c.body(await getBundleSbom(ctxOf(c), id), 200, {
    'Content-Type': 'application/vnd.cyclonedx+json', 'Content-Disposition': `attachment; filename="sbom-${id.slice(0, 8)}.cdx.json"`,
  });
});
api.patch('/requests/:id/priority', async (c) => c.json(await updatePriority(ctxOf(c), idOf(c.req.param('id')), await json(c))));
api.patch('/requests/:id/unblocker', async (c) => c.json(await setUnblocker(ctxOf(c), idOf(c.req.param('id')), await json(c))));
api.patch('/requests/:id/requires-imac', async (c) => c.json(await setRequiresImac(ctxOf(c), idOf(c.req.param('id')), await json(c))));
api.put('/requests/:id', async (c) => c.json(await updateContent(ctxOf(c), idOf(c.req.param('id')), await json(c))));
api.patch('/requests/:id/delivery', async (c) =>
  c.json(await updateDelivery(ctxOf(c), idOf(c.req.param('id')), await json(c))));

// RT-1353: the bulk acceptance queue with each row's AI check state; rows that did not pass need their own confirmation.
api.get('/accept-queue', async (c) => c.json(await acceptQueue(ctxOf(c))));
// RT-1473: why each delivered request still waits for acceptance (owner page /acceptance; same data as list_acceptance_blockers).
api.get('/acceptance-blockers', async (c) => {
  const ctx = ctxOf(c);
  if (!isStaff(ctx)) throw forbidden();
  return c.json(await listAcceptanceBlockers(ctx.env, { project: c.req.query('project') || undefined, limit: 200 }));
});
api.post('/bulk-accept', async (c) => c.json(await bulkAccept(ctxOf(c), await json(c))));
api.post('/requests/:id/actions', async (c) => {
  const body = await json(c);
  if (!(ACTIONS as readonly string[]).includes(String(body.action))) throw invalid('Thao tác không hợp lệ.');
  return c.json(await act(ctxOf(c), idOf(c.req.param('id')), body.action as Action, body,
    body.action === 'deliver' ? c.req.header('Idempotency-Key') : undefined));
});
api.post('/requests/:id/merge', async (c) => {
  const body = await json(c);
  const into = parseRequestCode(String(body.into ?? ''));
  if (into === null) throw invalid('Chọn yêu cầu nhận gộp.');
  return c.json(await mergeInto(ctxOf(c), idOf(c.req.param('id')), into, String(body.reason ?? '')));
});
api.post('/requests/:id/investigation', async (c) => c.json(await reportInvestigation(ctxOf(c), idOf(c.req.param('id')), await json(c))));
// { index } picks an offered answer; { text } is the typed "other" answer (RT-0553).
api.post('/requests/:id/answer', async (c) => {
  const body = await json(c);
  const id = idOf(c.req.param('id'));
  return c.json(body.text !== undefined ? await answerText(ctxOf(c), id, body.text) : await answerOption(ctxOf(c), id, body.index));
});
api.post('/requests/:id/audit', async (c) => c.json(await passAudit(ctxOf(c), idOf(c.req.param('id')))));
// Owner only: re-run the AI acceptance check on one request now; { dry: true } posts an internal table and changes nothing.
api.post('/requests/:id/accept-check', async (c) =>
  c.json(await recheckAcceptance(ctxOf(c), idOf(c.req.param('id')), await json(c), anthropicOpsClient(c.env, { timeoutMs: 300_000, maxRetries: 1, gateway: true }))));
// Correct or dismiss one criterion's AI acceptance conclusion (RT-0396): the owner or the requester's organisation.
api.post('/requests/:id/accept-overrides', async (c) => c.json(await overrideAcceptRow(ctxOf(c), idOf(c.req.param('id')), await json(c))));
// RT-1440: the fields the acceptance form asks for and the evidence the hub gathered for the delivery.
api.get('/requests/:id/accept-form', async (c) => c.json(await acceptForm(ctxOf(c), idOf(c.req.param('id')))));
api.post('/requests/:id/comments', async (c) =>
  c.json(await addComment(ctxOf(c), idOf(c.req.param('id')), await json(c))));
api.post('/requests/:id/tasks', async (c) => c.json(await addTask(ctxOf(c), idOf(c.req.param('id')), await json(c))));
api.patch('/tasks/:id', async (c) => c.json(await updateTask(ctxOf(c), idOf(c.req.param('id')), await json(c))));
api.post('/requests/:id/work-logs', async (c) =>
  c.json(await logWork(ctxOf(c), { ...(await json(c)), request_id: idOf(c.req.param('id')) }, c.req.header('Idempotency-Key')), 201));

api.post('/requests/:id/attachments', async (c) => {
  const length = Number(c.req.header('Content-Length') ?? 0);
  if (length > MAX_FILE_BYTES + 64 * 1024) throw invalid('Tệp vượt quá 15 MB.');
  const form = await c.req.formData();
  const file = form.get('file') as unknown;
  if (!(file instanceof File)) throw invalid('Thiếu tệp (trường "file").');
  const forComment = c.req.query('for') === 'comment';
  return c.json(await uploadAttachment(ctxOf(c), idOf(c.req.param('id')), file, forComment), 201);
});
// Orca F2 (RT-1536): a picked element from a page on the project's ui_hosts, behind orca_f2_enabled (pick-element.js).
api.get('/requests/:id/element-hosts', async (c) => c.json({ hosts: await elementHosts(ctxOf(c), idOf(c.req.param('id'))) }));
api.post('/requests/:id/element-evidence', async (c) => {
  if (Number(c.req.header('Content-Length') ?? 0) > ELEMENT_BODY_MAX_BYTES) throw invalid('Phần tử đã chọn vượt quá cỡ cho phép.');
  const body = await json(c);
  const origin = typeof body.origin === 'string' ? body.origin : '';
  // The body is untrusted: storeElementEvidence validates and redacts every field before anything is stored.
  return c.json(await storeElementEvidence(idOf(c.req.param('id')), body as unknown as ElementCapture, { ctx: ctxOf(c), origin }), 201);
});
api.get('/attachments/:id', async (c) => openAttachment(ctxOf(c), c.req.param('id'), c.req.query('download') === '1'));
api.delete('/attachments/:id', async (c) => {
  await deleteAttachment(ctxOf(c), c.req.param('id'));
  return c.body(null, 204);
});

// A page that crashed in the browser reports here; the line lands in Workers logs next to the server's own errors.
api.post('/client-errors', async (c) => {
  const report = clientErrorReport(c.get('actor'), await json(c));
  if (report) console.error(JSON.stringify(report));
  return c.body(null, 204);
});

api.get('/metrics/ai', async (c) => c.json(await aiMetrics(ctxOf(c))));
// Autonomy board (RT-0505): six metrics per ISO week, per project and overall; owner only.
api.get('/metrics/autonomy', async (c) => {
  const ctx = ctxOf(c);
  if (ctx.actor.kind !== 'owner') throw forbidden();
  return c.json(await autonomyMetrics(ctx, { project: c.req.query('project') ?? '', weeks: Number(c.req.query('weeks')) }));
});
// Model router (RT-1526, ADR 0164): mode, progress to 50 compared, agreement and cost per completed task by class; staff only.
api.get('/metrics/model-router', async (c) => {
  const ctx = ctxOf(c);
  if (!isStaff(ctx)) throw forbidden();
  return c.json(await modelRouterReport(ctx.env, { days: c.req.query('days') }));
});
// Demo growth loop (RT-1407, ADR 0152): weekly demo scores and their trend, the upgrades filed, AI growth per week; owner only.
api.get('/metrics/growth', async (c) => {
  const ctx = ctxOf(c);
  if (ctx.actor.kind !== 'owner') throw forbidden();
  const project = c.req.query('project') ?? '';
  const [scorecards, ai, growth] = await Promise.all([
    getDemoScorecards(ctx, { project, weeks: 12 }), aiGrowth(ctx, { project: project || undefined, weeks: 8 }), readGrowthConfig(c.env),
  ]);
  return c.json({ config: growth.config, unreadable: growth.unreadable, scorecards, ai });
});
// Per-project SLO and weekly error budget (RT-1167, ADR 0143); owner only. The drill injects failed probes, reads the hold, removes them.
api.get('/slo', async (c) => {
  if (ctxOf(c).actor.kind !== 'owner') throw forbidden();
  return c.json({ ...(await sloReport(c.env, Date.now(), c.req.query('project') ?? '')), last_simulation: await lastSimulation(c.env) });
});
api.post('/slo/simulate', async (c) => {
  const ctx = ctxOf(c);
  if (ctx.actor.kind !== 'owner') throw forbidden();
  const body = (await c.req.json()) as { project?: unknown };
  return c.json(await runSimulation(ctx, typeof body.project === 'string' ? body.project : '', Date.now()));
});
// Flow of the last 7 days for the "Hôm nay" tiles (RT-0862): waits by party, p90 lead time, sent-back rate; owner only.
api.get('/metrics/flow', async (c) => {
  const ctx = ctxOf(c);
  if (ctx.actor.kind !== 'owner') throw forbidden();
  return c.json(await recentFlow(ctx), 200, NO_STORE);
});
// Lesson book (RT-0507): patterns learned from reopens, send-backs and stall fixes; owner only.
api.get('/metrics/lessons', async (c) => {
  const ctx = ctxOf(c);
  if (ctx.actor.kind !== 'owner') throw forbidden();
  return c.json(await lessonBook(ctx.env, c.req.query('project') ?? ''));
});
// RT-0524: weekly reports and per-request value with its calculation; a partner sees its organisation only.
api.get('/metrics/weekly-reports', async (c) => c.json(await listWeeklyReports(ctxOf(c))));
// RT-1049: the dispatch self-assessment and the closed-loop tuning journal, for the owner and staff.
api.get('/metrics/dispatch-scorecard', async (c) => { const ctx = ctxOf(c); if (ctx.actor.kind !== 'owner') throw forbidden(); return c.json({ weeks: await listScorecards(ctx.env, 12) }); });
api.get('/metrics/tuning', async (c) => { const ctx = ctxOf(c); if (ctx.actor.kind !== 'owner') throw forbidden(); return c.json({ active: await activeExperiments(ctx.env), recent: await recentExperiments(ctx.env, 30), log: await tuningLog(ctx.env, 50) }); });
api.get('/metrics/value', async (c) => c.json(await recentValues(ctxOf(c))));
api.get('/metrics/performance', async (c) => c.json(await performanceReport(ctxOf(c), {
  from: c.req.query('from'), to: c.req.query('to'), project: c.req.query('project'),
})));
// Customer registry (RT-0321): one profile per customer, shared by every project.
api.get('/customers', async (c) => c.json(await listCustomers(ctxOf(c), c.req.query('q') ?? '', c.req.query('project') ?? '')));
api.post('/customers', async (c) => c.json(await saveCustomer(ctxOf(c), await json(c))));
api.post('/customers/enrich', async (c) => c.json(await enrichCustomer(ctxOf(c), await json(c))));
api.get('/customers/:id', async (c) => c.json(await getCustomer(ctxOf(c), { id: c.req.param('id') })));
api.post('/customers/:id/links', async (c) => c.json(await linkCustomerTenant(ctxOf(c), { ...(await json(c)), customer_id: c.req.param('id') })));

api.get('/costs', async (c) => { const ctx = ctxOf(c); return c.json(await listCostMonths(ctx, costOrg(ctx, c.req.query('org')))); });
api.get('/costs/:month', async (c) => {
  const ctx = ctxOf(c);
  return c.json(await getCostMonth(ctx, c.req.param('month'), costOrg(ctx, c.req.query('org'))));
});

api.get('/invoices', async (c) => c.json(await listInvoices(ctxOf(c))));
api.get('/invoices/:month', async (c) => {
  const month = c.req.param('month');
  const html = await invoiceHtml(ctxOf(c), month);
  const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' };
  if (c.req.query('download') === '1') headers['content-disposition'] = `attachment; filename="hoa-don-${month}.html"`;
  return new Response(html, { headers });
});
api.post('/invoices/:month', async (c) => {
  const ctx = ctxOf(c);
  canManageMonthInvoices(ctx);
  return c.json(await issueMonthInvoice(
    c.env, ctx, c.req.param('month'), ctx.actor.name, c.req.query('replace') === '1', c.req.header('Idempotency-Key'),
  ), 201);
});
api.post('/invoices/:month/send', async (c) => {
  canManageMonthInvoices(ctxOf(c));
  return c.json(await emailInvoice(c.env, c.req.param('month')));
});

api.get('/admin/users', async (c) => c.json(await listUsers(ctxOf(c))));
api.put('/admin/users', async (c) => c.json(await saveUser(ctxOf(c), await json(c))));
api.get('/admin/devices', async (c) => c.json(await listDevices(ctxOf(c))));
api.post('/admin/device-links', async (c) => c.json(await ownerDeviceLink(ctxOf(c), await json(c))));
api.post('/admin/devices/:id/revoke', async (c) => c.json(await revokeDevice(ctxOf(c), idOf(c.req.param('id')))));
api.get('/admin/orgs', async (c) => c.json(await listOrgs(ctxOf(c))));
api.put('/admin/orgs', async (c) => c.json(await saveOrg(ctxOf(c), await json(c))));
api.put('/admin/projects', async (c) => c.json(await saveProject(ctxOf(c), await json(c))));
api.get('/projects/:id/approval-policy', async (c) => c.json(await getApprovalPolicy(ctxOf(c), c.req.param('id'))));
api.put('/projects/:id/approval-policy', async (c) => c.json(await saveApprovalPolicy(ctxOf(c), c.req.param('id'), await json(c))));

// "Hôm nay" box (RT-0518 A2), owner only: the day's ranking, an owner refresh (3 a day) and moves/dismissals.
api.get('/today', async (c) => c.json(await todayView(ctxOf(c), anthropicOpsClient(c.env, TODAY_CLIENT)), 200, NO_STORE));
api.post('/today/refresh', async (c) => c.json(await refreshToday(ctxOf(c), anthropicOpsClient(c.env, TODAY_CLIENT)), 200, NO_STORE));
api.post('/today/edit', async (c) => c.json(await editToday(ctxOf(c), await json(c)), 200, NO_STORE));

// Search by words (RT-0518 A4): a sentence to filter fields and synonyms; staff only get the AI, others the plain text back.
api.post('/search/parse', async (c) => c.json(await parseSearch(ctxOf(c), anthropicOpsClient(c.env, TODAY_CLIENT), await json(c)), 200, NO_STORE));

// Keyword search (RT-1688, ADR 0174): ranked hits from the FTS5 index, inside the caller's organisation like the list.
api.get('/search', async (c) => {
  const limit = c.req.query('limit');
  if (limit !== undefined && !/^\d{1,3}$/.test(limit)) throw invalid('Giới hạn kết quả không hợp lệ.');
  const status = c.req.query('status');
  const hits = await searchRequests(ctxOf(c), c.req.query('q') ?? '', {
    project: c.req.query('project') || undefined, status: status ? status.split(',').filter(Boolean) : undefined,
    limit: limit === undefined ? undefined : Number(limit),
  });
  return c.json({ hits }, 200, NO_STORE);
});

// Living roadmap (RT-0556), owner only.
api.get('/roadmap', async (c) => c.json(await roadmapView(ctxOf(c))));

// Machine sync, owner side (ADR 0038). The machines themselves use /api/sync (src/routes/sync.ts).
api.get('/devices', async (c) => c.json(await listSyncDevices(ctxOf(c))));
api.post('/devices/enrol-code', async (c) => c.json(await createEnrolCode(ctxOf(c), clientIp(c.req.raw)), 201));
api.delete('/devices/recovery', async (c) => c.json(await clearRecovery(ctxOf(c), clientIp(c.req.raw))));
for (const decision of ['approve', 'reject', 'revoke'] as const) {
  api.post(`/devices/:id/${decision}`, async (c) => c.json(await decideDevice(ctxOf(c), c.req.param('id'), decision, clientIp(c.req.raw))));
}
// Project library and account administration (ADR 0039).
api.route('/library', library);
// Goals (RT-0520, ADR 0100): owner and agent only.
api.route('/goals', goals);
// Line notes on a delivered diff (RT-1535, Orca F1), behind orca_f1_enabled.
api.route('/requests', diffNotes);
