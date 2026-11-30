import type { Env } from '../env';
import { dailyCap, monthlyAiCap, weeklyCap } from '../services/aiusage';
import { EVIDENCE_TOOLS, callEvidenceTool } from './inspectEvidence';
import { PAGE_TOOLS, callPageTool } from './inspectPages';
import { PROBE_TOOLS, callProbeTool } from './inspectProbes';
import { DOCUMENT_TOOLS, callDocumentTool } from './inspectDocuments';
import { CHAT_TOOLS, callChatTool } from './inspectChat';
import { FAULT_TOOLS, callFaultTool, type FaultPorts } from './inspectFaults';
import { REPO_TOOLS, callRepoTool } from '../services/repoTools';
import { ALERT_TOOLS, callAlertTool } from './inspectAlerts';
import { LOG_TOOLS, callLogTool } from './inspectLogs';
import { CONSOLE_TOOLS, callConsoleTool, type ConsolePorts } from './inspectConsoles';
import { PARTNER_INSPECT_TOOLS, callPartnerInspectTool } from './inspectPartner';
import type { ChatCapture } from '../services/chatShot';
import type { DocumentsCapture } from '../services/documentsShot';
import type { PageCapture } from '../services/pageShot';
import type { Capture } from '../services/roleShot';
import type { VoiceCapture } from '../services/voiceShot';
import { DEFAULT_MONTHLY_USD, MAX_ASK_ROUNDS, MAX_ATTEMPTS, MAX_READINGS } from '../services/triage';

/**
 * Read-only inspection console for the hub's own AI assistants (RT-0180). Request Tracking is itself the hub, so its
 * "admin console" for the ops agent and the acceptance check is this endpoint: read tools on the live data (state and AI
 * runs here; a delivery's files and test report in inspectEvidence.ts, RT-0193), behind its own key (RT_INSPECT_TOKEN),
 * so the assistants never hold the agent key that can change requests.
 */

type Row = Record<string, unknown>;
interface RpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

const DETAIL_MAX = 600;
const EVENTS_MAX = 200;
const RUNS_MAX = 20;

const idArg = { id: { type: 'string', description: 'Request code or number, e.g. "RT-0159" or "159".' } };
export const INSPECT_TOOLS = [
  {
    name: 'request_timeline',
    description: 'Live state and full timeline of one request: status, type, priority, severity, customer (tenant), who it waits on, key timestamps, and every event (kind, actor, time, detail), oldest first. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: idArg },
  },
  {
    name: 'ai_runs',
    description: 'The AI pre-review (triage) runs of one request: state, attempts, model, completeness, questions asked, recommendation, suggested type, priority and severity (with tier and estimate), and the request\'s current type, priority, severity and customer; proposed standard version, tokens, cost and error; plus this month\'s AI spend by kind and the limits in force. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: idArg },
  },
  {
    name: 'recent_triage',
    description: 'The latest AI pre-review (triage) of recent requests across the hub (RT-0272), newest first: per request its code, project, customer, creation time, the AI\'s suggested type, priority and severity beside the request\'s current values (held = the AI\'s classification is still in force), and the later classification or content edits by a person (ai_classified / content_edited events). Use it to find live evidence that the AI classified new requests and that people could change it. Optional project filter; limit 1-50 (default 20). Read only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Project id, e.g. "request-tracking"; omit for every project.' },
        limit: { type: 'number', description: 'How many requests, 1-50 (default 20).' },
      },
    },
  },
  ...EVIDENCE_TOOLS,
  ...PAGE_TOOLS,
  ...PROBE_TOOLS,
  ...DOCUMENT_TOOLS,
  ...CONSOLE_TOOLS,
  ...CHAT_TOOLS,
  ...FAULT_TOOLS,
  ...REPO_TOOLS,
  ...ALERT_TOOLS,
  ...LOG_TOOLS,
  ...PARTNER_INSPECT_TOOLS,
] as const;

const clip = (value: unknown, max = DETAIL_MAX): string => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

function requestId(args: Record<string, unknown>): number | null {
  const match = /(\d+)\s*$/.exec(String(args.id ?? ''));
  return match ? Number(match[1]) : null;
}

async function timeline(env: Env, id: number): Promise<unknown> {
  const request = await env.DB.prepare(
    `SELECT id, project_id, title, status, priority, type, severity, tenant_id, tenant_name, requester_name, waiting_on, waiting_note, waiting_until,
            created_at, decided_at, started_at, delivered_at, closed_at, updated_at
       FROM requests WHERE id = ?`,
  ).bind(id).first<Row>();
  if (!request) return null;
  const events = await env.DB.prepare(
    `SELECT kind, actor, actor_kind, detail, created_at FROM events WHERE request_id = ? ORDER BY created_at, id LIMIT ${EVENTS_MAX}`,
  ).bind(id).all<Row>();
  return { request, events: (events.results ?? []).map((event) => ({ ...event, detail: clip(event.detail) })) };
}

async function aiRuns(env: Env, id: number): Promise<unknown> {
  const runs = await env.DB.prepare(
    `SELECT id, state, attempts, model, completeness, questions, asked, recommendation, reason, suggested_type,
            suggested_priority, suggested_severity, tier, estimate_hours, proposed_title, proposed_description, proposed_criteria, handling, auto_decision,
            input_tokens, output_tokens, cost_usd, error, request_updated_at, created_at
       FROM triage WHERE request_id = ? ORDER BY id LIMIT ${RUNS_MAX}`,
  ).bind(id).all<Row>();
  // RT-0290: what the request carries now, beside what the AI suggested, so a check can see the AI's classification held.
  const current = await env.DB.prepare('SELECT type, priority, severity, tenant_id, tenant_name FROM requests WHERE id = ?').bind(id).first<Row>();
  const month = `${new Date().toISOString().slice(0, 7)}-01`;
  const spend = await env.DB.prepare(
    'SELECT kind, COUNT(*) AS calls, ROUND(SUM(cost_usd), 4) AS cost_usd FROM ai_usage WHERE created_at >= ? GROUP BY kind ORDER BY kind',
  ).bind(month).all<Row>();
  const cap = Number(env.TRIAGE_MONTHLY_USD) > 0 ? Number(env.TRIAGE_MONTHLY_USD) : DEFAULT_MONTHLY_USD;
  return {
    request: current ?? null,
    runs: (runs.results ?? []).map((run) => ({ ...run, reason: clip(run.reason), proposed_description: clip(run.proposed_description, 1500) })),
    month_spend: { since: month, by_kind: spend.results ?? [] },
    limits: { ai_daily_usd: dailyCap(env), ai_weekly_usd: weeklyCap(env), ai_monthly_usd: monthlyAiCap(env), triage_monthly_usd: cap, max_readings_per_request: MAX_READINGS, max_attempts_per_reading: MAX_ATTEMPTS, max_question_rounds: MAX_ASK_ROUNDS },
  };
}

const RECENT_MAX = 50;

/** RT-0272: the newest triage run of each recent request, its suggestion beside the request's current classification. */
async function recentTriage(env: Env, args: Record<string, unknown>): Promise<unknown> {
  const asked = Math.trunc(Number(args.limit));
  const limit = Number.isFinite(asked) && asked > 0 ? Math.min(asked, RECENT_MAX) : RUNS_MAX;
  const project = typeof args.project === 'string' ? args.project.trim() : '';
  const rows = await env.DB.prepare(
    `SELECT r.id, r.project_id, r.title, r.status, r.tenant_id, r.tenant_name, r.created_at,
            r.type, r.priority, r.severity, t.state, t.model, t.suggested_type, t.suggested_priority, t.suggested_severity,
            t.created_at AS triaged_at
       FROM requests r
       JOIN triage t ON t.id = (SELECT MAX(id) FROM triage WHERE request_id = r.id AND state = 'ok')
      WHERE (? = '' OR r.project_id = ?)
      ORDER BY r.id DESC LIMIT ${limit}`,
  ).bind(project, project).all<Row>();
  const list = rows.results ?? [];
  const ids = list.map((row) => Number(row.id));
  const edits = ids.length
    ? await env.DB.prepare(
      `SELECT request_id, kind, actor, actor_kind, detail, created_at FROM events
        WHERE kind IN ('ai_classified', 'content_edited') AND request_id IN (${ids.map(() => '?').join(', ')})
        ORDER BY created_at, id`,
    ).bind(...ids).all<Row>()
    : { results: [] as Row[] };
  const byRequest = new Map<number, Row[]>();
  for (const edit of edits.results ?? []) {
    const key = Number(edit.request_id);
    byRequest.set(key, [...(byRequest.get(key) ?? []), { kind: edit.kind, actor: edit.actor, actor_kind: edit.actor_kind, detail: clip(edit.detail, 300), at: edit.created_at }]);
  }
  const held = (suggested: unknown, current: unknown) => !suggested || suggested === current;
  return {
    project: project || 'all',
    requests: list.map((row) => ({
      code: `RT-${String(row.id).padStart(4, '0')}`, project_id: row.project_id, title: clip(row.title, 160), status: row.status,
      tenant: row.tenant_id ? { id: row.tenant_id, name: row.tenant_name } : null, created_at: row.created_at, triaged_at: row.triaged_at,
      model: row.model,
      suggested: { type: row.suggested_type, priority: row.suggested_priority, severity: row.suggested_severity },
      current: { type: row.type, priority: row.priority, severity: row.severity },
      held: held(row.suggested_type, row.type) && held(row.suggested_priority, row.priority) && held(row.suggested_severity, row.severity),
      edits: byRequest.get(Number(row.id)) ?? [],
    })),
  };
}

const text = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

export async function callInspectTool(
  env: Env, name: string, args: Record<string, unknown>, capture?: Capture, voiceCapture?: VoiceCapture, pageCapture?: PageCapture,
  documentsCapture?: DocumentsCapture, consolePorts?: ConsolePorts, chatCapture?: ChatCapture,
  faultPorts?: FaultPorts,
): Promise<unknown> {
  if (name === 'recent_triage') return text(await recentTriage(env, args));
  const id = requestId(args);
  // Page and list tools first: the lists need no request (RT-0284).
  const page = await callPageTool(env, name, id, args, pageCapture);
  if (page) return page;
  // Push status and the live-latency probe (RT-0389); push_status needs no request.
  const probes = await callProbeTool(env, name, id, args);
  if (probes) return probes;
  // The documents dry run and the customer map (RT-0283); project_tenants needs no request either.
  const documents = await callDocumentTool(env, name, id, args, documentsCapture);
  if (documents) return documents;
  const logs = await callLogTool(env, name, args);
  if (logs) return logs;
  // Console hosts, untrusted screenshot and machine-path probe (RT-0297); console_hosts needs no request.
  const consoles = await callConsoleTool(env, name, id, args, consolePorts);
  if (consoles) return consoles;
  // The chat page shot, the delivery's test cases and the chat limits (RT-0401); chat_limits needs no request.
  const chat = await callChatTool(env, name, id, args, chatCapture);
  if (chat) return chat;
  // The saved-view check and the simulated-fault shots (RT-0399).
  const faults = await callFaultTool(env, name, id, args, faultPorts);
  if (faults) return faults;
  // A project's repository files and change history (RT-0458); needs no request.
  const repo = await callRepoTool(env, name, args);
  if (repo) return repo;
  // A project's active product alerts (RT-0721); needs no request.
  const alerts = await callAlertTool(env, name, args);
  if (alerts) return alerts;
  // The partner gateway's audit log, limits and live probe (RT-0585); need no request.
  const partner = await callPartnerInspectTool(env, name, args);
  if (partner) return partner;
  if (id === null) return text({ code: 'INVALID', message: 'id is required, e.g. "RT-0159".' }, true);
  const evidence = await callEvidenceTool(env, name, id, args, capture, voiceCapture);
  if (evidence) return evidence;
  const result = name === 'request_timeline' ? await timeline(env, id) : name === 'ai_runs' ? await aiRuns(env, id) : undefined;
  if (result === undefined) return text({ code: 'UNKNOWN_TOOL', message: `No tool ${name}.` }, true);
  if (result === null) return text({ code: 'NOT_FOUND', message: `No request ${id}.` }, true);
  return text(result);
}

async function handle(env: Env, message: RpcMessage): Promise<unknown | null> {
  if (message.id === undefined || message.id === null) return null;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
  switch (message.method) {
    case 'initialize':
      return ok({
        protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'request-tracking-inspect', title: 'Request Tracking (read only)', version: '1.10.0' },
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: INSPECT_TOOLS });
    case 'tools/call':
      return ok(await callInspectTool(env, String(message.params?.name ?? ''), (message.params?.arguments ?? {}) as Record<string, unknown>));
    default:
      return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
  }
}

/** Stateless MCP over HTTP, like the main server, with only the read tools above. */
export async function handleInspect(env: Env, request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
  }
  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map((message) => handle(env, message as RpcMessage)))).filter((reply) => reply !== null);
    return replies.length ? Response.json(replies) : new Response(null, { status: 202 });
  }
  const reply = await handle(env, body as RpcMessage);
  return reply === null ? new Response(null, { status: 202 }) : Response.json(reply);
}
