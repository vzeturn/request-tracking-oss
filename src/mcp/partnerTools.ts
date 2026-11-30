import { invalid } from '../env';
import { PRIORITIES, REQUEST_TYPES, SEVERITIES, STATUSES, parseRequestCode, type RequestDetail, type RequestSummary } from '../shared';
import type { Ctx } from '../services/context';
import { listProjects } from '../services/admin';
import { createRequest, getRequest, listRequests, loadRow } from '../services/requests';
import { act, addComment, answerOption } from '../services/workflow';
import { listPartnerKeys, mintPartnerKey, partnerAudit, revokePartnerKey } from '../services/partnerKeys';

/**
 * The tools a partner organisation's own AI agent may call on `/mcp/partner` (RT-0523, ADR 0085). The whitelist is this
 * list and nothing else. Every tool runs as a partner Actor of the key's organisation, so the services' org scoping and the
 * workflow RULES decide what it may see and do, exactly as for a partner person on the web. Request text from the partner
 * is data: it goes through createRequest / addComment unchanged and no AI is called here.
 */

type Args = Record<string, unknown>;
export interface PartnerTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Writes a request (counts against the per-day creation limit). */
  creates?: boolean;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const ID = str('Request code or number, e.g. "RT-0012" or "12".');

export function requestIdOf(args: Args): number | null {
  return typeof args.id === 'string' || typeof args.id === 'number' ? parseRequestCode(String(args.id)) : null;
}
function rid(args: Args): number {
  const id = requestIdOf(args);
  if (id === null) throw invalid('id must be a request code such as RT-0012.');
  return id;
}
const text = (args: Args, key: string): string | undefined => (typeof args[key] === 'string' ? (args[key] as string) : undefined);

const REQUEST_KEYS = [
  'project_id', 'type', 'title', 'priority', 'severity', 'description', 'business_reason', 'current_behavior', 'expected_behavior',
  'steps_to_reproduce', 'acceptance_criteria', 'location', 'environment', 'affected_scope', 'desired_date', 'tenant_id', 'tenant_name',
] as const;

const summary = (r: RequestSummary) => ({
  id: r.id, code: r.code, project_id: r.project_id, title: r.title, type: r.type, priority: r.priority, status: r.status,
  waiting_on: r.waiting_on || null, waiting_note: r.waiting_note, waiting_options: r.waiting_options,
  tasks_done: r.tasks_done, tasks_total: r.tasks_total, created_at: r.created_at, updated_at: r.updated_at,
});

/** What the partner agent reads of one request: no more than the partner sees on the web (getRequest already hides internals). */
export function partnerView(d: RequestDetail) {
  const delivered = d.delivered_at !== null;
  return {
    ...summary(d),
    description: d.description, acceptance_criteria: d.acceptance_criteria,
    open_question: d.waiting_on === 'partner' || d.status === 'needs_info'
      ? { waiting_on: d.status === 'needs_info' ? 'partner' : d.waiting_on, note: d.waiting_note, options: d.waiting_options }
      : null,
    progress: { done: d.tasks_done, total: d.tasks_total },
    tasks: d.tasks.map((t) => ({ title: t.title, status: t.status })),
    delivery: delivered
      ? { delivered_at: d.delivered_at, solution: d.solution, result: d.result, verification: d.verification, partner_check: d.partner_check }
      : null,
    comments: d.comments.slice(-30).map((c) => ({ kind: c.kind, author: c.author, body: c.body, created_at: c.created_at })),
    actions: d.actions,
  };
}

export const PARTNER_TOOLS: PartnerTool[] = [
  {
    name: 'list_projects',
    description: 'Projects of your organisation that requests can be filed against (id, name, description).',
    inputSchema: obj({}),
    run: async (ctx) => (await listProjects(ctx)).map((p) => ({ id: p.id, name: p.name, description: p.description, kind: p.kind })),
  },
  {
    name: 'create_request',
    description: 'File a new request for one of your projects. It waits for the team\'s approval (status "submitted"). ' +
      'Write in Vietnamese: title 10-150 characters, description at least 30, acceptance_criteria one checkable condition per line. ' +
      'Required fields depend on type (bug also needs severity, current_behavior, expected_behavior, steps_to_reproduce).',
    creates: true,
    inputSchema: obj({
      project_id: str('Project id from list_projects.'), type: str('Kind of request.', { enum: REQUEST_TYPES }),
      title: str('10-150 characters.'), priority: str('Priority.', { enum: PRIORITIES }),
      severity: str('Required for type "bug".', { enum: SEVERITIES }), description: str('What is needed (>= 30 characters).'),
      business_reason: str('Why it matters.'), current_behavior: str('What happens now.'), expected_behavior: str('What should happen.'),
      steps_to_reproduce: str('Steps, for a bug.'), acceptance_criteria: str('One checkable condition per line.'),
      location: str('Screen or place in the product.'), environment: str('Device, browser, version.'),
      affected_scope: str('Who or what is affected.'), desired_date: str('YYYY-MM-DD, optional.'),
      tenant_id: str('Optional: the customer (tenant) this concerns.'), tenant_name: str('Optional: that customer\'s name.'),
    }, ['project_id', 'type', 'title', 'priority', 'description']),
    run: async (ctx, args) => {
      const input: Args = {};
      for (const key of REQUEST_KEYS) if (args[key] !== undefined) input[key] = args[key];
      return partnerView(await createRequest(ctx, input));
    },
  },
  {
    name: 'list_requests',
    description: 'Requests of your organisation, newest change first (at most 300): status, who it waits on, progress.',
    inputSchema: obj({
      status: { type: 'array', items: { type: 'string', enum: STATUSES }, description: 'Only these statuses.' },
      project_id: str('Only this project.'), q: str('Words in the title, or a request code.'),
    }),
    run: async (ctx, args) => (await listRequests(ctx, {
      status: Array.isArray(args.status) ? args.status.filter((s): s is string => typeof s === 'string' && (STATUSES as readonly string[]).includes(s)) : undefined,
      project: text(args, 'project_id'), q: text(args, 'q'),
    })).map(summary),
  },
  {
    name: 'get_request',
    description: 'One request of your organisation: status, open question (what the team waits on you for, with answer options), ' +
      'tasks and progress, the delivery (solution, result, verification, what only you can check) once delivered, comments and the actions you may take.',
    inputSchema: obj({ id: ID }, ['id']),
    run: async (ctx, args) => partnerView(await getRequest(ctx, rid(args))),
  },
  {
    name: 'add_comment',
    description: 'Comment on a request of your organisation (1-5000 characters). When the work waits on you, a comment counts as your answer.',
    inputSchema: obj({ id: ID, body: str('The comment.') }, ['id', 'body']),
    run: async (ctx, args) => partnerView(await addComment(ctx, rid(args), { body: text(args, 'body') ?? '' })),
  },
  {
    name: 'answer_question',
    description: 'Answer what the team asked you (get_request open_question): pick one of its options by option_index (0-based), ' +
      'or write the answer in answer (at least 5 characters). A request in needs_info goes back to the team with your answer.',
    inputSchema: obj({
      id: ID, option_index: { type: 'integer', minimum: 0, description: 'Index of the chosen option.' }, answer: str('Free-text answer.'),
    }, ['id']),
    run: async (ctx, args) => {
      const id = rid(args);
      if (args.option_index !== undefined) return partnerView(await answerOption(ctx, id, args.option_index));
      const answer = (text(args, 'answer') ?? '').trim();
      if (!answer) throw invalid('Give option_index or answer.');
      const row = await loadRow(ctx, id);
      if (row.status === 'needs_info') return partnerView(await act(ctx, id, 'resubmit', { note: answer }));
      if (row.status === 'in_progress' && row.waiting_on === 'partner') return partnerView(await addComment(ctx, id, { body: answer }));
      throw invalid('Nothing on this request waits for your answer; use add_comment.');
    },
  },
  {
    name: 'confirm_delivery',
    description: 'Accept a delivered request of your organisation (status "delivered" → "accepted"), after checking what partner_check asks. ' +
      'If the result is not right, do not call this: add_comment with what is wrong instead.',
    inputSchema: obj({
      id: ID, note: str('Optional note.'),
      partner_confirmation: str('When the request has a partner_check: who checked it, what and the result (at least 10 characters; RT-1419).'),
      waivers: {
        type: 'array', maxItems: 50,
        description: 'Only while the AI check of this delivery has lines not met: why you accept each one anyway, by its line number (RT-1418).',
        items: obj({ line: { type: 'integer', minimum: 1 }, reason: str('At least 10 characters.') }, ['line', 'reason']),
      },
    }, ['id']),
    run: async (ctx, args) => partnerView(await act(ctx, rid(args), 'accept', {
      note: text(args, 'note'), partner_confirmation: text(args, 'partner_confirmation'), waivers: args.waivers,
    })),
  },
];

// ---------- the owner's key management (merged into TOOLS in tools.ts) ----------

const KEY_TOOL_SCHEMA = {
  org: str('Organisation id from list_orgs, e.g. "acme".'),
};

/** Owner / agent tools over partner agent keys; minting and revoking are the owner's or the iMac's only (partnerKeys.ts). */
export const PARTNER_KEY_TOOLS: PartnerTool[] = [
  {
    name: 'partner_agent_key_create',
    description: 'Mint a key for a partner organisation\'s own AI agent (RT-0523): it calls the hub\'s /mcp/partner with ' +
      '"Authorization: Bearer <key>" and sees only that organisation. The key is returned ONCE; hand it to the partner over a private ' +
      'channel, never in a comment, request or log. limits default to 120 calls/hour, 1000/day, 30 new requests/day.',
    inputSchema: obj({
      ...KEY_TOOL_SCHEMA, label: str('2-60 characters: who or what holds the key, e.g. "Acme ops agent".'),
      expires_days: { type: 'integer', minimum: 1, maximum: 730, description: 'Optional: the key stops working after this many days.' },
      limits: obj({
        per_hour: { type: 'integer', minimum: 1 }, per_day: { type: 'integer', minimum: 1 }, creates_per_day: { type: 'integer', minimum: 1 },
      }),
    }, ['org', 'label']),
    run: (ctx, args) => mintPartnerKey(ctx, args),
  },
  {
    name: 'partner_agent_key_list',
    description: 'Partner agent keys (no secrets): org, label, limits, expiry, revoked_at, last_used_at, calls_total, calls_today.',
    inputSchema: obj({ org: str('Only this organisation.') }),
    run: (ctx, args) => listPartnerKeys(ctx, text(args, 'org')),
  },
  {
    name: 'partner_agent_key_revoke',
    description: 'Revoke a partner agent key at once: every later call with it is refused (401).',
    inputSchema: obj({ key_id: str('The 8-character key id from partner_agent_key_list.') }, ['key_id']),
    run: (ctx, args) => revokePartnerKey(ctx, args.key_id),
  },
  {
    name: 'partner_agent_audit',
    description: 'What partner agents did, newest first: key id, org, tool, request id, outcome (ok or an error code such as ' +
      'RATE_LIMITED, NOT_FOUND, AUTH_REVOKED), short error, time.',
    inputSchema: obj({
      org: str('Only this organisation.'), key_id: str('Only this key.'),
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Rows, default 100.' },
    }),
    run: (ctx, args) => partnerAudit(ctx, { org: text(args, 'org'), key_id: text(args, 'key_id'), limit: args.limit }),
  },
];
