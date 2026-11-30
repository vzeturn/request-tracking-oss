import type { Env } from '../env';
import { requestCode } from '../shared';
import { browserDocumentsCapture, documentsShot, type DocumentsCapture } from '../services/documentsShot';
import { TENANT_ID_RE, tenantOptions } from '../services/projectTenants';
import { httpLibraryClient, type LibraryClient } from '../services/libraryClient';
import { isViewport } from '../services/roleShot';
import { base64 } from '../services/triageImages';
import type { McpResult } from './inspectEvidence';

/**
 * Tools of the read-only inspection console for the "from documents" intake and the customer map (RT-0283, for RT-0271).
 * `documents_screenshot` dry-runs /documents as the sender's test account: chooses a project and customer, hands over a
 * synthetic file and runs the analysis, which stores nothing; nothing is ever created, sent or pre-reviewed.
 * `project_tenants` gives a project's customers as id and display name only, and the customer saved on requests.
 * Every call is written to inspect_reads.
 */

type Row = Record<string, unknown>;
const PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAVED_MAX = 200;

/** The console reads the customer list as staff would; this actor never writes and is not a person. */
const INSPECTOR = { kind: 'owner', id: 'inspect', name: 'Trợ lý kiểm tra (AI)', source: 'mcp' } as const;

export const DOCUMENT_TOOLS = [
  {
    name: 'documents_screenshot',
    description: 'Dry run of the "from documents" page (/documents) of the running Request Tracking as a sender (partner test account): chooses `project` and `tenant` in its pickers, hands over one synthetic text file (or `text`) and runs the real analysis, then returns the picture plus what it saw: whether the customer field showed and its options, the intake calls and their status, the drafts the analysis returned (title, project_id, tenant_id, tenant_name, type, ready) and the page as text. The analysis stores nothing; the create button is never pressed, so no request is made, nothing is mailed or posted and no pre-review runs. One analysis spends a little AI. Capture session scoped to request `id` and the project\'s organisation, revoked right after. Logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: {
        id: { type: 'string', description: 'The request being checked, e.g. "RT-0271" (the session is scoped to it).' },
        project: { type: 'string', description: 'Project id to choose in the picker (list_projects); empty = let the assistant decide.' },
        tenant: { type: 'string', description: 'Customer id of that project to choose (project_tenants); empty = let the assistant decide.' },
        text: { type: 'string', description: 'Content of the synthetic file, at most 3000 characters; default a short kitchen-ticket change request.' },
        viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Screen size, default desktop.' },
      },
    },
  },
  {
    name: 'project_tenants',
    description: 'Customer (tenant) map of a project: its kind (saas or dedicated), whether its customer list can be read, and each customer as id and display name only, read live from the project like the pickers on /new and /documents. Also the customers saved on that project\'s requests (id, name, count; "platform" = no customer) and, with `id`, the customer saved on that request. Read only, logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project'],
      properties: {
        project: { type: 'string', description: 'Project id, e.g. "shop-api".' },
        id: { type: 'string', description: 'Optional request code, e.g. "RT-0271": also return the customer saved on it.' },
      },
    },
  },
] as const;

const json = (value: unknown, isError = false): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

async function logRead(env: Env, requestId: number, tool: string, detail: string | null, found: boolean): Promise<void> {
  await env.DB.prepare('INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(requestId, tool, detail, 'inspect', new Date().toISOString()).run();
  console.log(JSON.stringify({ event: 'inspect_read', request: requestId, tool, detail, found }));
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

async function documents(env: Env, id: number, args: Record<string, unknown>, capture?: DocumentsCapture): Promise<McpResult> {
  const project = str(args.project);
  const tenant = str(args.tenant);
  const viewport = args.viewport ?? 'desktop';
  if ((project && !PROJECT_RE.test(project)) || (tenant && !TENANT_ID_RE.test(tenant)) || (tenant && !project) || !isViewport(viewport)) {
    return json({ code: 'INVALID', message: 'project must be a project id; tenant a customer id of that project (needs project); viewport "desktop" or "mobile".' }, true);
  }
  const detail = `${project || '-'}:${tenant || '-'}`;
  const shooter = capture ?? (env.BROWSER ? browserDocumentsCapture(env.BROWSER) : null);
  if (!shooter) {
    await logRead(env, id, 'documents_screenshot', detail, false);
    return json({ code: 'UNAVAILABLE', message: 'Browser rendering is not configured on this hub.' }, true);
  }
  let shot;
  try {
    shot = await documentsShot(env, shooter, id, viewport, { project, tenant, text: str(args.text) });
  } catch (error) {
    await logRead(env, id, 'documents_screenshot', detail, false);
    console.error(JSON.stringify({ event: 'documents_screenshot_failed', request: id, error: error instanceof Error ? error.message : String(error) }));
    return json({ code: 'CAPTURE_FAILED', message: 'The page could not be run; try again shortly.' }, true);
  }
  await logRead(env, id, 'documents_screenshot', detail, !('missing' in shot));
  if ('missing' in shot) return json({ code: 'NOT_FOUND', message: shot.missing === 'request' ? `No request ${id}.` : `No active project ${project}.` }, true);
  const meta = {
    request: id, role: shot.role, test_account: shot.account, url: shot.url, viewport: shot.viewport, chosen: { project, tenant },
    stored: 'nothing: analysis only, the create button was not pressed', taken_at: new Date().toISOString(), seen: shot.seen,
  };
  return { content: [{ type: 'text', text: JSON.stringify(meta, null, 1) }, { type: 'image', data: base64(shot.png), mimeType: 'image/png' }] };
}

async function tenants(env: Env, id: number | null, args: Record<string, unknown>, client: LibraryClient): Promise<McpResult> {
  const project = str(args.project);
  if (!PROJECT_RE.test(project)) return json({ code: 'INVALID', message: 'project must be a project id from list_projects.' }, true);
  const row = await env.DB.prepare('SELECT id, name, kind FROM projects WHERE id = ?').bind(project).first<Row>();
  if (!row) {
    await logRead(env, id ?? 0, 'project_tenants', project, false);
    return json({ code: 'NOT_FOUND', message: `No project ${project}.` }, true);
  }
  const live = await tenantOptions({ env, actor: INSPECTOR, defer: (work) => { void work.catch(() => undefined); } }, project, client);
  const saved = await env.DB.prepare(
    `SELECT tenant_id, MAX(tenant_name) AS tenant_name, COUNT(*) AS requests FROM requests WHERE project_id = ?
      GROUP BY tenant_id ORDER BY requests DESC, tenant_id LIMIT ${SAVED_MAX}`,
  ).bind(project).all<Row>();
  let request: Row | null = null;
  if (id !== null) {
    const r = await env.DB.prepare('SELECT id, project_id, tenant_id, tenant_name FROM requests WHERE id = ?').bind(id).first<Row>();
    request = r ? { code: requestCode(Number(r.id)), project_id: r.project_id, tenant_id: r.tenant_id || 'platform', tenant_name: r.tenant_name || 'Cả platform' }
      : { code: requestCode(id), missing: true };
  }
  await logRead(env, id ?? 0, 'project_tenants', project, true);
  return json({
    project: { id: row.id, name: row.name, kind: row.kind },
    customer_list: { available: live.available, count: live.tenants.length, tenants: live.tenants },
    saved_on_requests: (saved.results ?? []).map((t) => ({ tenant_id: t.tenant_id || 'platform', tenant_name: t.tenant_name || 'Cả platform', requests: t.requests })),
    ...(request ? { request } : {}),
  });
}

/** Runs one documents tool; undefined when `name` is not one of them. `id` is null when no request was named. */
export async function callDocumentTool(
  env: Env, name: string, id: number | null, args: Record<string, unknown>, capture?: DocumentsCapture, client: LibraryClient = httpLibraryClient,
): Promise<McpResult | undefined> {
  if (name === 'project_tenants') return tenants(env, id, args, client);
  if (name !== 'documents_screenshot') return undefined;
  if (id === null) return json({ code: 'INVALID', message: 'id is required, e.g. "RT-0271".' }, true);
  return documents(env, id, args, capture);
}
