import type { Env } from '../env';
import { STATUSES, requestCode } from '../shared';
import { TENANT_ID_RE } from '../services/projectTenants';
import { CUSTOMER_ID_RE } from '../services/customers';
import { isShotRole, isViewport, SHOT_ROLES } from '../services/roleShot';
import { LIBRARY_TABS, SHOT_PAGES, browserPageCapture, isShotPage, pageShot, type PageCapture } from '../services/pageShot';
import { base64 } from '../services/triageImages';
import type { McpResult } from './inspectEvidence';

/**
 * Page and list tools of the read-only inspection console (RT-0284, for RT-0272): the edit form of a request
 * (with its customer field when the project is SaaS), the request list with its customer filter, and the requests and projects
 * behind them as data. Read only; every call is written to inspect_reads (request 0 when no request was named).
 */

type Row = Record<string, unknown>;

const LIST_DEFAULT = 50;
const LIST_MAX = 200;
const PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const project = { type: 'string', description: 'Project id, e.g. "request-tracking"; list_projects gives the ids and which are SaaS.' };
const tenant = { type: 'string', description: 'A customer (tenant) id of that project, or "platform" for requests about the whole platform (no customer).' };

export const PAGE_TOOLS = [
  {
    name: 'page_screenshot',
    description: 'Screenshot of a page of the running Request Tracking as a partner or the owner sees it, plus what the page shows as text (headings, every drop-down with its chosen value and options, buttons and which are on, request rows, hints and errors, visible text): read that text, the picture may not reach you. Also `quality`: accessibility findings from axe-core (WCAG 2.2 AA, counts per impact and the worst rules with an example element) and loading figures measured in the page (lcp_ms, cls, fcp_ms, ttfb_ms, dom_ready_ms, transfer_kb, script_kb, requests); scripts/ux_audit.py compares them with docs/ux-baseline.json. Pages: "form" the edit form of request `id` (/r/<id>/edit; it says so when the request can no longer be edited; new requests are collected by the chat, see chat_screenshot); "list" the request list filtered by `project`, `tenant` and `kpi` (default all); "request" the page of request `id`; "library" the project library (/library, or one `project` with its `tab`) as an organisation admin of `org` (or of the project\'s organisation) sees it, read live from the project: partner = a test organisation-admin account, every action and identity step-up refused; "customers" the customer registry (/customers, or one `customer`); "app" the "Ứng dụng & thông báo" page (/app) with its install and device-notification cards (push_status gives the server side); "costs" the cost page (/costs, narrowed to `org` when given); "evidence" the check page of a signed evidence bundle (/evidence/`bundle`, RT-0517) linked to request `id`: verdict of the server and in-browser Ed25519 check. Test account, capture session scoped to request `id` and the project\'s organisation, read only, revoked right after; nothing is ever sent. Logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'role', 'page'],
      properties: {
        id: { type: 'string', description: 'The request being checked, e.g. "RT-0272" (the session is scoped to it).' },
        role: { type: 'string', enum: SHOT_ROLES, description: 'Whose view: "partner" (the project\'s organisation) or "owner".' },
        page: { type: 'string', enum: SHOT_PAGES, description: 'Which page.' },
        project,
        tenant,
        org: { type: 'string', description: 'Library page without a project: whose organisation (e.g. "acme"); default the request\'s. Costs page: the organisation filter.' },
        tab: { type: 'string', enum: LIBRARY_TABS, description: 'Library page with a project: overview (default), platform (platform admin accounts) or tenants (customers).' },
        customer: { type: 'string', description: 'Customers page only: one customer id of the registry (e.g. "blue-bay-resort"); default the list.' },
        bundle: { type: 'string', description: 'Evidence page only: the bundle id (UUID) from the evidence_signed event of request `id`.' },
        kpi: { type: 'string', enum: ['all', 'open', 'owner', 'partner', 'ai', 'hub', 'scheduled', 'done'], description: 'List page only: the status tile, default "all".' },
        viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Screen size, default desktop (1280 wide); mobile is 390 wide.' },
      },
    },
  },
  {
    name: 'list_requests',
    description: 'Requests as data, newest first: code, title, status, type, priority, project (and whether it is SaaS), customer (tenant id and name, empty = whole platform), who it waits on, created and updated times. Filters: project, tenant ("platform" = no customer), status. With a project, also the count of requests per customer. Read only, logged.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        project,
        tenant,
        status: { type: 'string', description: `Comma-separated statuses among ${STATUSES.join(', ')}; default all.` },
        limit: { type: 'number', description: `Rows, default ${LIST_DEFAULT}, at most ${LIST_MAX}.` },
      },
    },
  },
  {
    name: 'list_projects',
    description: 'Active projects as data: id, name, organisation and kind ("saas" = many customers, the form asks which customer; "dedicated" = one customer, no customer field). Read only, logged.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
] as const;

export const PAGE_TOOL_NAMES: readonly string[] = PAGE_TOOLS.map((tool) => tool.name);

const json = (value: unknown, isError = false): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

async function logRead(env: Env, requestId: number, tool: string, detail: string | null, found: boolean): Promise<void> {
  await env.DB.prepare('INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(requestId, tool, detail, 'inspect', new Date().toISOString()).run();
  console.log(JSON.stringify({ event: 'inspect_read', request: requestId, tool, detail, found }));
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Project and tenant arguments, checked; an error message when one is malformed. */
function filters(args: Record<string, unknown>): { project: string; tenant: string } | string {
  const projectId = str(args.project);
  const tenantId = str(args.tenant);
  if (projectId && !PROJECT_RE.test(projectId)) return 'project must be a project id from list_projects.';
  if (tenantId && tenantId !== 'platform' && !TENANT_ID_RE.test(tenantId)) return 'tenant must be a customer id or "platform".';
  return { project: projectId, tenant: tenantId };
}

async function screenshot(env: Env, id: number, args: Record<string, unknown>, capture?: PageCapture): Promise<McpResult> {
  const { role, page } = args;
  const viewport = args.viewport ?? 'desktop';
  const checked = filters(args);
  const kpi = str(args.kpi);
  const tab = str(args.tab);
  const org = str(args.org);
  const customer = str(args.customer);
  const bundle = str(args.bundle);
  const detail = `${String(page)}:${String(role)}`;
  if (!isShotRole(role) || !isViewport(viewport) || !isShotPage(page) || typeof checked === 'string' || (kpi && !/^[a-z]{2,12}$/.test(kpi)) || (tab && !(LIBRARY_TABS as readonly string[]).includes(tab)) || (org && !PROJECT_RE.test(org)) || (customer && !CUSTOMER_ID_RE.test(customer)) || (page === 'evidence' && !/^[0-9a-f-]{36}$/.test(bundle))) {
    return json({ code: 'INVALID', message: typeof checked === 'string' ? checked : `role must be "partner" or "owner"; page one of ${SHOT_PAGES.join(', ')}; viewport "desktop" or "mobile".` }, true);
  }
  const shooter = capture ?? (env.BROWSER ? browserPageCapture(env.BROWSER) : null);
  if (!shooter) {
    await logRead(env, id, 'page_screenshot', detail, false);
    return json({ code: 'UNAVAILABLE', message: 'Browser rendering is not configured on this hub.' }, true);
  }
  let shot;
  try {
    shot = await pageShot(env, shooter, id, role, viewport, page, { project: checked.project, tenant: checked.tenant, kpi, tab, org, customer, bundle });
  } catch (error) {
    await logRead(env, id, 'page_screenshot', detail, false);
    console.error(JSON.stringify({ event: 'page_screenshot_failed', request: id, role, page, error: error instanceof Error ? error.message : String(error) }));
    return json({ code: 'CAPTURE_FAILED', message: 'The page could not be captured; try again shortly.' }, true);
  }
  await logRead(env, id, 'page_screenshot', detail, !('missing' in shot));
  if ('missing' in shot) return json({ code: 'NOT_FOUND', message: shot.missing === 'request' ? `No request ${id}.` : shot.missing === 'org' ? `No organisation ${org}.` : `No project ${checked.project}.` }, true);
  const meta = {
    request: id, role: shot.role, test_account: shot.account, page: shot.page, url: shot.url, viewport: shot.viewport,
    taken_at: new Date().toISOString(), seen: shot.seen, ...(shot.quality ? { quality: shot.quality } : {}),
  };
  return { content: [{ type: 'text', text: JSON.stringify(meta, null, 1) }, { type: 'image', data: base64(shot.png), mimeType: 'image/png' }] };
}

async function listRequests(env: Env, args: Record<string, unknown>): Promise<McpResult> {
  const checked = filters(args);
  if (typeof checked === 'string') return json({ code: 'INVALID', message: checked }, true);
  const statuses = str(args.status).split(',').map((s) => s.trim()).filter(Boolean);
  if (statuses.some((s) => !(STATUSES as readonly string[]).includes(s))) return json({ code: 'INVALID', message: `status among ${STATUSES.join(', ')}.` }, true);
  const asked = Number(args.limit);
  const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, LIST_MAX) : LIST_DEFAULT;
  const where: string[] = [];
  const binds: unknown[] = [];
  if (checked.project) { where.push('r.project_id = ?'); binds.push(checked.project); }
  if (checked.tenant) { where.push('r.tenant_id = ?'); binds.push(checked.tenant === 'platform' ? '' : checked.tenant); }
  if (statuses.length) { where.push(`r.status IN (${statuses.map(() => '?').join(', ')})`); binds.push(...statuses); }
  const rows = await env.DB.prepare(
    `SELECT r.id, r.title, r.status, r.type, r.priority, r.project_id, p.name AS project_name, p.kind AS project_kind,
            r.tenant_id, r.tenant_name, r.waiting_on, r.created_at, r.updated_at
       FROM requests r JOIN projects p ON p.id = r.project_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.id DESC LIMIT ?`,
  ).bind(...binds, limit).all<Row>();
  await logRead(env, 0, 'list_requests', [checked.project, checked.tenant, statuses.join(',')].join('|').slice(0, 200), true);
  const requests = (rows.results ?? []).map((r) => ({ code: requestCode(Number(r.id)), ...r }));
  if (!checked.project) return json({ filter: { tenant: checked.tenant || null, status: statuses }, count: requests.length, requests });
  const tenants = await env.DB.prepare(
    `SELECT tenant_id, MAX(tenant_name) AS tenant_name, COUNT(*) AS requests FROM requests WHERE project_id = ?
      GROUP BY tenant_id ORDER BY requests DESC, tenant_id LIMIT ${LIST_MAX}`,
  ).bind(checked.project).all<Row>();
  return json({
    filter: { project: checked.project, tenant: checked.tenant || null, status: statuses }, count: requests.length, requests,
    per_customer: (tenants.results ?? []).map((t) => ({ ...t, tenant_id: t.tenant_id || 'platform', tenant_name: t.tenant_name || 'Cả platform' })),
  });
}

async function listProjects(env: Env): Promise<McpResult> {
  const rows = await env.DB.prepare('SELECT id, name, org, kind FROM projects WHERE active = 1 ORDER BY sort, name').all<Row>();
  await logRead(env, 0, 'list_projects', null, true);
  return json({ projects: rows.results ?? [] });
}

/** Runs one page tool; undefined when `name` is not one of them. `id` is null when no request was named. */
export async function callPageTool(env: Env, name: string, id: number | null, args: Record<string, unknown>, capture?: PageCapture): Promise<McpResult | undefined> {
  if (name === 'list_requests') return listRequests(env, args);
  if (name === 'list_projects') return listProjects(env);
  if (name !== 'page_screenshot') return undefined;
  if (id === null) return json({ code: 'INVALID', message: 'id is required, e.g. "RT-0272".' }, true);
  return screenshot(env, id, args, capture);
}
