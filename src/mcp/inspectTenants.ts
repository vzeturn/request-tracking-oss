import type { Env } from '../env';
import { requestCode } from '../shared';
import { tenantOptions } from '../services/projectTenants';
import { httpLibraryClient, type LibraryClient } from '../services/libraryClient';
import type { McpResult } from './inspectEvidence';

/**
 * The customer map of the read-only inspection console (RT-0283, for RT-0271): `project_tenants` gives a project's
 * customers as id and display name only, and the customer saved on requests. Every call is written to inspect_reads.
 * (The dry run of the "from documents" page went away with that page, RT-1690.)
 */

type Row = Record<string, unknown>;
const PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAVED_MAX = 200;

/** The console reads the customer list as staff would; this actor never writes and is not a person. */
const INSPECTOR = { kind: 'owner', id: 'inspect', name: 'Trợ lý kiểm tra (AI)', source: 'mcp' } as const;

export const TENANT_TOOLS = [
  {
    name: 'project_tenants',
    description: 'Customer (tenant) map of a project: its kind (saas or dedicated), whether its customer list can be read, and each customer as id and display name only, read live from the project like the customer picker of the request form. Also the customers saved on that project\'s requests (id, name, count; "platform" = no customer) and, with `id`, the customer saved on that request. Read only, logged.',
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

/** Runs the customer-map tool; undefined when `name` is not it. `id` is null when no request was named. */
export async function callTenantTool(
  env: Env, name: string, id: number | null, args: Record<string, unknown>, client: LibraryClient = httpLibraryClient,
): Promise<McpResult | undefined> {
  return name === 'project_tenants' ? tenants(env, id, args, client) : undefined;
}
