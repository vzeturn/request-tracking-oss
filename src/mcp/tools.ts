import { AppError, forbidden, invalid, type Env } from '../env';
import {
  FIELD_LABELS, INVESTIGATION_STAGES, PRIORITIES, REQUEST_TYPES, SEVERITIES, STATUSES, TASK_STATUSES, WORK_KINDS, parseRequestCode,
  requiredFields, type RequestType,
} from '../shared';
import { costOrg, isStaff, type Ctx } from '../services/context';
import { listProjects, saveProject } from '../services/admin';
import { TOOLCHAINS } from '../services/toolchains';
import { listOrgs } from '../services/orgs';
import { getKnowledge, saveKnowledge } from '../services/knowledge';
import { getProjectMap, saveProjectMap } from '../services/projectMap';
import { getAttachmentTool, type ToolContent } from './attachmentTool';
import { uploadLink } from '../services/uploadLinks';
import { assertPhysicalImac, createRequest, getRequest, listRequests, updateDelivery } from '../services/requests';
import { act, addComment, confirmDelivery, saveHandoff } from '../services/workflow';
import { waitOrDecide, type WaitDecisionInput } from '../services/decisionAnswer';
import { DECISION_OPTION } from './decisionSchema';
import { claimWork, watcherCheckin } from '../services/fleet';
import { mergeInto } from '../services/merge';
import { reportInvestigation } from '../services/investigation';
import { addTask, getCostMonth, listCostMonths, logWork, updateTask } from '../services/work';
import { OPS_TOOLS } from './opsTools';
import { STANDARDS_TOOLS } from './standardsTools';
import { PLATFORM_TOOLS } from './platformTools';
import { CLOUD_TOOLS } from './cloudTools';
import { CUSTOMER_TOOLS } from './customerTools';
import { CAPABILITY_TOOLS } from './capabilityTools';
import { ACCEPTANCE_TOOLS } from './acceptanceTools';
import { WAIVER_TOOLS } from './waiverTools';
import { UI_CHECK_TOOLS } from './uiCheckTools';
import { DEMO_TOOLS } from './demoTools';
import { POST_RELEASE_TOOLS } from './postReleaseTools';
import { SLO_TOOLS } from './sloTools';
import { RUNBOOK_TOOLS } from './runbookTools';
import { PARTNER_KEY_TOOLS } from './partnerTools';
import { DOC_READ_KEY_TOOLS } from './docReadTools';
import { GOAL_TOOLS } from './goalTools';
import { MODEL_ROUTER_TOOLS } from './modelRouterTools';
import { COMPARE_TOOLS } from './compareTools';
import { withCompare } from '../services/compareRun';
import { SOAK_TOOLS } from './soakTools';
import { withModelRoutes } from '../services/modelRouterRun';
import { briefLessons, lessonBook } from '../services/lessons';
import { similarRequests } from '../services/requestSimilar';
import { searchRequests } from '../services/requestSearch';
import { syncRequestVectors, vectorStatus } from '../services/requestVectors';
import { embeddingUsage } from '../services/embeddings';

type Args = Record<string, unknown>;
export type { ToolContent };
interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown | ToolContent[]>;
}

const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const num = (description: string) => ({ type: 'number', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const ID = str('Request code or number, e.g. "RT-0012" or "12".');
/** Automated test results of a delivery (RT-0193): what the acceptance check reads instead of a claim in prose. */
const TESTS = {
  type: 'object', additionalProperties: false, required: ['command', 'passed', 'failed'],
  description: 'Automated test results of this delivery: the exact command and its counts, taken from the real run. The AI acceptance check reads them.',
  properties: {
    command: str('The exact test command that ran, e.g. "pnpm vitest run test/inspect.test.ts".'),
    passed: { type: 'integer', minimum: 0 }, failed: { type: 'integer', minimum: 0 }, skipped: { type: 'integer', minimum: 0 },
    failures: {
      type: 'array', maxItems: 20, description: 'Failing tests, at most 20.',
      items: { type: 'object', additionalProperties: false, required: ['name', 'message'], properties: { name: str('Test name.'), message: str('Failure message, short.') } },
    },
    ran_at: str('When it ran, ISO instant with offset.'),
  },
};
const FILES = {
  type: 'array', items: { type: 'string' },
  description: 'Ids of files you uploaded through upload_link (at most 20); they are attached to this comment for the requester to see.',
};
/** Evidence per acceptance criterion (RT-0396): one box per criterion, in the order the criteria are written. */
const EVIDENCE = {
  type: 'array', maxItems: 30,
  description: 'One box per acceptance criterion, in order: what was checked and seen (text), links, or ids of files you ' +
    'uploaded through upload_link (mask guests\' personal data before uploading); or na:true with the reason in text. ' +
    'When sent, every criterion needs a box.',
  items: obj({
    criterion: str('The criterion as written on the request.'),
    na: { type: 'boolean', description: 'Not applicable; text is then the reason (at least 10 characters).' },
    text: str('Where you checked and what you saw (at least 20 characters without a file or link), or the reason with na.'),
    links: { type: 'array', items: { type: 'string' }, maxItems: 5, description: 'http(s) links: a log, a page, a build.' },
    attachment_ids: { type: 'array', items: { type: 'string' }, maxItems: 6, description: 'Files from upload_link for this criterion.' },
  }, ['criterion']),
};
/** Optional idempotency key (RT-0367): a retry with the same key returns the first result instead of writing twice. */
const IDEMPOTENCY = str('Optional, 8-128 chars [A-Za-z0-9_.:-]. Send the same key when retrying the same call: it returns the first result instead of recording twice.');
const idemKey = (args: Args): string | undefined => {
  const value = args.idempotency_key;
  if (value !== undefined && value !== null && typeof value !== 'string') throw invalid('idempotency_key must be a string.');
  return value ?? undefined;
};
const ids = (args: Args): string[] | undefined =>
  (Array.isArray(args.attachment_ids) ? args.attachment_ids.filter((v): v is string => typeof v === 'string') : undefined);

function rid(args: Args): number {
  const id = parseRequestCode(String(args.id ?? ''));
  if (id === null) throw invalid('id must be a request code such as RT-0012.');
  return id;
}
const text = (args: Args, key: string): string | undefined => (typeof args[key] === 'string' ? (args[key] as string) : undefined);

const REQUIRED_BY_TYPE = REQUEST_TYPES.map(
  (type: RequestType) => `${type}: ${requiredFields(type).join(', ')}`,
).join('; ');

const REQUEST_FIELDS = {
  project_id: str('Project id from list_projects.'),
  type: str('Kind of request.', { enum: REQUEST_TYPES }),
  title: str('10-150 characters, Vietnamese, says what changes.'),
  priority: str('Priority.', { enum: PRIORITIES }),
  severity: str('Required for type "bug".', { enum: SEVERITIES }),
  description: str(`${FIELD_LABELS.description} (>= 30 chars).`),
  business_reason: str(FIELD_LABELS.business_reason),
  current_behavior: str(FIELD_LABELS.current_behavior),
  expected_behavior: str(FIELD_LABELS.expected_behavior),
  steps_to_reproduce: str(FIELD_LABELS.steps_to_reproduce),
  acceptance_criteria: str(`${FIELD_LABELS.acceptance_criteria}, one checkable condition per line.`),
  location: str(FIELD_LABELS.location),
  environment: str(FIELD_LABELS.environment),
  affected_scope: str(FIELD_LABELS.affected_scope),
  desired_date: str('YYYY-MM-DD, optional.'),
};

export const TOOLS: Tool[] = [
  {
    name: 'list_projects',
    description: 'Projects that requests can be filed against, with the local repository path of each on this machine.',
    inputSchema: obj({}),
    run: (ctx) => listProjects(ctx, true),
  },
  {
    name: 'list_orgs',
    description: 'Organisations whose projects are tracked here; each project belongs to one, and its people see only its projects.',
    inputSchema: obj({}),
    run: (ctx) => listOrgs(ctx),
  },
  {
    name: 'save_project',
    description: 'Create or update a project (id is the stable key). Use when the owner starts a new project; org decides who may see it (list_orgs).',
    inputSchema: obj({
      id: str('Lowercase key, a-z 0-9 and dashes.'), name: str('Display name.'), org: str('Organisation id from list_orgs: a partner\'s organisation for their projects, "sr" for the owner\'s own.'),
      description: str('One line.'), repo_path: str('Local repository path, e.g. ~/Projects/shop-api.'),
      cost_project_id: str('Id of the project in the cost statement, if billed.'),
      active: { type: 'boolean' }, sort: num('Order in lists.'),
      kind: { type: 'string', enum: ['saas', 'dedicated'], description: 'saas: many customers, onboarded step by step in the library; dedicated: an app built for one customer (no customer tab). Omit to keep the current kind.' },
      toolchain: str('RT-0667: the toolchain its work needs; the hub wakes the account\'s routine for that toolchain (its general routine when it has none). "" = not known; omit to keep.', { enum: ['', ...TOOLCHAINS] }),
    }, ['id', 'name', 'org']),
    run: (ctx, args) => saveProject(ctx, args),
  },
  {
    name: 'get_project_map',
    description: 'RT-1166: the structured map of a project (modules, tables, APIs, MCP, hosts, key names, links to other projects, sensitive areas) with its freshness and graded coverage. Without project_id: one status line per active project.',
    inputSchema: obj({ project_id: str('Project id; omit for the overview.') }),
    run: (ctx, args) => getProjectMap(ctx, text(args, 'project_id') ?? ''),
  },
  {
    name: 'update_project_map',
    description:
      'RT-1166: save a new version of a project\'s map, written from the code and the handover. `map` is an object: summary, modules [{name,path,purpose}], ' +
      'tables [{name,db,purpose}], apis [{route,purpose}], mcp [{name,purpose}], hosts [{name,kind,detail}], keys [key NAMES only], ' +
      'links [{project,direction in|out|both,via,data,sensitive}] (both directions with each linked project), sensitive [{what,why}], ' +
      'questions [{q,expect:[terms]}] (>= 10 standard questions: where a feature lives, which tables, who calls whom; every expect term must appear in the code). ' +
      'The hub grades coverage against the repository snapshot and returns it. Never include secrets, key values or personal data.',
    inputSchema: obj({ project_id: str('Project id from list_projects.'), map: { type: 'object', description: 'The map body, as described.' } }, ['project_id', 'map']),
    run: (ctx, args) => saveProjectMap(ctx, { project_id: text(args, 'project_id'), map: args.map }),
  },
  {
    name: 'get_project_knowledge',
    description: 'What the Request Tracking AI knows about a project (curated summary + repository snapshot). Without project_id: a status line per project.',
    inputSchema: obj({ project_id: str('Project id; omit for the overview.') }),
    run: (ctx, args) => getKnowledge(ctx, text(args, 'project_id') ?? ''),
  },
  {
    name: 'update_project_knowledge',
    description:
      'Keep the Request Tracking AI informed about a project, so it classifies, prioritises and schedules requests correctly. ' +
      'summary (you write it, <= 8000 chars, Vietnamese or English): what the product does, who uses it, main modules and their ' +
      'business meaning, what is fragile or money/data-critical, current phase and known constraints. Update it when the ' +
      'architecture, modules or domain change. snapshot + commit_sha are pushed by rt-watcher from the repository; do not hand-write them. ' +
      'Never include secrets, keys, passwords or customer personal data.',
    inputSchema: obj({
      project_id: str('Project id from list_projects.'), summary: str('Curated project brief.'),
      snapshot: str('Repository snapshot (watcher only).'), commit_sha: str('HEAD the snapshot was taken at.'),
    }, ['project_id']),
    run: (ctx, args) => saveKnowledge(ctx, {
      project_id: text(args, 'project_id'), summary: text(args, 'summary'), snapshot: text(args, 'snapshot'), commit_sha: text(args, 'commit_sha'),
    }),
  },
  {
    name: 'list_requests',
    description:
      'Requests, newest change first. Default: the work queue (approved + in_progress + needs_info). ' +
      'Pass status to see others, e.g. ["submitted"] for requests still waiting for the owner.',
    inputSchema: obj({
      status: { type: 'array', items: { type: 'string', enum: STATUSES } },
      project: str('Project id.'), q: str('Words in the title or the text of a request (accents optional: "may in" finds "máy in"), or a request code.'),
    }),
    // RT-1526: staff also get model_route (the model router's recommendation) for the iMac watcher;
    // RT-1538: and compare (Orca F4 variants) on opted-in requests while orca_f4_enabled is on.
    run: async (ctx, args) => withCompare(ctx, await withModelRoutes(ctx, await listRequests(ctx, {
      status: Array.isArray(args.status) && args.status.length ? (args.status as string[]) : ['approved', 'in_progress', 'needs_info'],
      project: text(args, 'project'), q: text(args, 'q'),
    }))),
  },
  {
    name: 'find_similar_requests',
    description:
      'Existing requests whose title looks like a text (accents and case do not count), most alike first, with a similarity 0..1. ' +
      'Call it before create_request, and when a new request may repeat an older one (link the older one in a comment instead of filing twice).',
    inputSchema: obj({
      text: str('The title or a short description of the work.'), project: str('Only this project id.'),
      exclude_id: ID, limit: num('Results (default 5, at most 20).'), min: num('Lowest similarity kept, 0..1 (default 0.3).'),
    }, ['text']),
    run: async (ctx, args) => similarRequests(ctx, {
      text: text(args, 'text') ?? '', project: text(args, 'project'),
      exclude_id: args.exclude_id === undefined ? undefined : parseRequestCode(String(args.exclude_id)) ?? undefined,
      limit: Math.min(Math.max(Math.trunc(Number(args.limit)) || 5, 1), 20),
      min: Number(args.min) > 0 && Number(args.min) <= 1 ? Number(args.min) : 0.3,
    }),
  },
  {
    name: 'search_requests',
    description:
      'Search requests by words and by meaning (keyword index fused with the vector index): finds related requests even when they share no word ' +
      'with the query, e.g. an older solved request about the same problem. Hits carry a snippet; read one with get_request.',
    inputSchema: obj({
      q: str('What to look for: words, a sentence or a request code.'), project: str('Only this project id.'),
      status: { type: 'array', items: { type: 'string', enum: STATUSES } }, limit: num('Results (default 20, at most 50).'),
    }, ['q']),
    run: async (ctx, args) => searchRequests(ctx, text(args, 'q') ?? '', {
      project: text(args, 'project'), limit: args.limit === undefined ? undefined : Number(args.limit),
      status: Array.isArray(args.status) && args.status.length ? (args.status as string[]) : undefined,
    }),
  },
  {
    name: 'search_index',
    description:
      'The semantic search index (RT-1688): action "status" (default) = vectors on record, requests still to embed and the embedding cost per month; ' +
      'action "sync" = embed one more batch now (the cron does this every 5 minutes; use it to back-fill faster).',
    inputSchema: obj({ action: str('status or sync.', { enum: ['status', 'sync'] }), batch: num('Requests per sync round (default 40, at most 100).') }),
    run: async (ctx, args) => {
      if (!isStaff(ctx)) throw forbidden();
      const synced = args.action === 'sync' ? await syncRequestVectors(ctx.env, Number(args.batch) || undefined) : undefined;
      return { ...(synced ? { synced } : {}), ...(await vectorStatus(ctx.env)), usage: await embeddingUsage(ctx.env) };
    },
  },
  {
    name: 'get_request',
    description: 'Everything about one request: content, tasks, comments (internal ones too), files, logged work, history and the actions you may take. ' +
      'project_lessons: the rules learned from past rework of this project (RT-0507); follow them.',
    inputSchema: obj({ id: ID }, ['id']),
    run: async (ctx, args) => {
      const detail = await getRequest(ctx, rid(args));
      return { ...detail, project_lessons: await briefLessons(ctx.env, detail.project_id) };
    },
  },
  {
    name: 'get_lessons',
    description: 'RT-1578: the lesson book of a project (read only): the patterns that keep sending work back with the rule learned, and the latest lessons with their source request. ' +
      'Without project_id: every project. get_request already carries the top 5 as project_lessons.',
    inputSchema: obj({ project_id: str('Project id from list_projects; omit for all projects.') }),
    run: (ctx, args) => lessonBook(ctx.env, text(args, 'project_id') ?? ''),
  },
  {
    name: 'create_request',
    description:
      'Record work the OWNER asked for directly in a session (not through the portal) so the partner sees it and its cost. ' +
      'It is created already approved. Fill every field a partner would have to fill; write in Vietnamese. ' +
      `Required text fields by type — ${REQUIRED_BY_TYPE}. requires_imac true only for work that needs a real machine (macOS/Xcode, on-site devices, owner device login), RT-1072.`,
    inputSchema: obj({ ...REQUEST_FIELDS, requires_imac: { type: 'boolean' } }, ['project_id', 'type', 'title', 'priority', 'description']),
    run: (ctx, args) => {
      if (args.requires_imac === true && ctx.actor.kind === 'agent') assertPhysicalImac(args); // RT-1072
      return createRequest(ctx, args, { ownerDirect: true, requiresImac: args.requires_imac === true });
    },
  },
  {
    name: 'start_work',
    description: 'Move an approved request to in_progress. Optionally set the estimate and the planned date in the same call.',
    inputSchema: obj({
      id: ID, note: str('Optional note for the partner.'), estimate_hours: num('Estimated attended hours.'),
      estimate_cost_vnd: num('Estimated cost in VND.'), planned_date: str('YYYY-MM-DD.'),
    }, ['id']),
    run: async (ctx, args) => {
      const id = rid(args);
      if (args.estimate_hours !== undefined || args.estimate_cost_vnd !== undefined || args.planned_date !== undefined) {
        await updateDelivery(ctx, id, {
          estimate_hours: args.estimate_hours as number | undefined,
          estimate_cost_vnd: args.estimate_cost_vnd as number | undefined,
          planned_date: text(args, 'planned_date'),
        });
      }
      return act(ctx, id, 'start', { note: text(args, 'note') });
    },
  },
  {
    name: 'update_progress',
    description: 'Update the estimate, planned date, solution or result of a request without changing its status.',
    inputSchema: obj({
      id: ID, estimate_hours: num('Hours.'), estimate_cost_vnd: num('VND.'), planned_date: str('YYYY-MM-DD.'),
      solution: str('What was/will be done, for the partner, in Vietnamese.'), result: str('Outcome and how to check it.'),
    }, ['id']),
    run: (ctx, args) => updateDelivery(ctx, rid(args), {
      estimate_hours: args.estimate_hours as number | undefined,
      estimate_cost_vnd: args.estimate_cost_vnd as number | undefined,
      planned_date: text(args, 'planned_date'), solution: text(args, 'solution'), result: text(args, 'result'),
    }),
  },
  {
    name: 'ask_for_info',
    description: 'Ask the requester a question; the request waits in needs_info and returns to its previous status when they answer.',
    inputSchema: obj({ id: ID, question: str('The question, in Vietnamese, specific enough to answer in one reply.') }, ['id', 'question']),
    run: (ctx, args) => act(ctx, rid(args), 'request_info', { note: text(args, 'question') }),
  },
  {
    name: 'merge_requests',
    description:
      'Fold a duplicate request into another of the same project: the duplicate is cancelled with a pointer, its files, cost and ' +
      'open tasks move across and its content is carried over as a comment. Keep the request that covers more problems; a request ' +
      'already in progress can only be the one kept. Use only for requests that truly ask for the same thing.',
    inputSchema: obj({
      id: str('The duplicate to fold away (RT-xxxx), status submitted, needs_info or approved.'),
      into: str('The request that stays (RT-xxxx).'),
      reason: str('Why they are the same, in Vietnamese; shown to the partner.'),
    }, ['id', 'into', 'reason']),
    run: (ctx, args) => {
      const into = parseRequestCode(String(args.into ?? ''));
      if (into === null) throw invalid('into must be a request code such as RT-0012.');
      return mergeInto(ctx, rid(args), into, text(args, 'reason') ?? '');
    },
  },
  {
    name: 'report_findings',
    description:
      'For an incident or bug under investigation: publish what you found so far, in plain Vietnamese the requester can pass on ' +
      'to their customer, with the expected time of resolution. The requester is e-mailed at once, the request page shows it as ' +
      'the current investigation status, and the ETA becomes the planned date. Call it as soon as you have first findings, and ' +
      'again whenever the stage changes or the ETA moves.',
    inputSchema: obj({
      id: ID,
      stage: { type: 'string', enum: [...INVESTIGATION_STAGES], description: 'investigating: still looking; identified: cause found; fixing: fix under way; monitoring: fixed, being watched.' },
      findings: str('What was found: the cause or what is known so far, in plain Vietnamese, no internal paths or code names.'),
      impact: str('Who and what is affected (which sites, functions, how many users), in Vietnamese.'),
      workaround: str('What users can do meanwhile, in Vietnamese; omit when there is nothing.'),
      customer_message: str('A short, polite message in Vietnamese the requester can forward to their customer as it is: what happened, what is being done, when it is expected to be fixed.'),
      eta: str('Expected resolution time as an ISO instant with offset, e.g. 2026-11-18T17:00:00+07:00. Realistic, not optimistic.'),
    }, ['id', 'stage', 'findings', 'customer_message', 'eta']),
    run: (ctx, args) => reportInvestigation(ctx, rid(args), args),
  },
  {
    name: 'deliver',
    description:
      'Hand the work over. Before calling it, check the result yourself on the running product (open the site or call the API) ' +
      'against every acceptance criterion and write what you checked in verification. With a verification and no partner_check ' +
      'the request closes as done (in_progress -> accepted): nobody has to accept it. Set partner_check only for what you truly ' +
      'cannot check yourself (their device or hardware, their accounts or real data, a sign-off on wording or look); the request ' +
      'then waits in delivered and the partner is e-mailed exactly that. solution = what was changed; result = outcome and where ' +
      'it is live. Vietnamese, no internal jargon. Lead with the outcome in the first sentence: the owner reads the first 1-2 lines of result in the list and opens the request for the rest. ' +
      'A criterion that only works at the store, the hotel or on a real device needs partner_check (who tries what, where; RT-1419). ' +
      'After a reopen, verification answers each line the last AI check left not met, one line each starting "AI <n>:" (RT-1420). ' +
      'A change the requester can see on screen (layout, design, wording, a new or changed page) must carry its screenshots: ' +
      'upload them with upload_link and pass attachment_ids with a note saying what to look at (see the server instructions). ' +
      'Prefer evidence: one box per acceptance criterion (what you saw, a link or uploaded files, or na with a reason). ' +
      'Every task must be finished first: close each with update_task (status done, or cancelled with a note); while one is still ' +
      'todo/doing the deliver is refused naming the open tasks, unless open_tasks_reason says why (then it waits for the owner, never closes by itself; RT-1525). ' +
      'Code live but a release gate still soaking (RT-1531): with setting soak_post_delivery on, pass soak_until and soak_check instead of ' +
      'waiting in scheduled; the soak becomes an after-delivery check: report_soak passed settles it, failed (or no result by soak_until plus grace) reopens the request. ' +
      'After finishing a feature or fix, also call handover_project with the refreshed brief, console tool list and current root key.',
    inputSchema: obj({
      id: ID, solution: str('Solution.'), result: str('Result and where it is live.'),
      verification: str('What you checked yourself and what you saw, one line per acceptance criterion.'),
      partner_check: str('Only what the partner alone can check, as steps they can follow. Leave out when nothing is left for them.'),
      note: str('Comment shown to the requester with the hand-over; required with attachment_ids (what each picture shows).'),
      attachment_ids: FILES, evidence: EVIDENCE,
      tests: TESTS, idempotency_key: IDEMPOTENCY,
      no_screenshot_reason: str('A UI-visible change without pictures: why there is nothing to capture (at least 10 characters); logged on the request (RT-1353).'),
      no_tasks_reason: str('A feature or bug without a task: why none was needed (at least 10 characters); logged on the request (RT-1354).'),
      open_tasks_reason: str('Only when a task of the request is still open (todo/doing) at hand-over: why (at least 10 characters). Logged on the request and shown to the owner on the acceptance check; the delivery then never closes by itself (RT-1525).'),
      no_tests_reason: str('A change, feature or bug without the tests field: why no automated tests apply (at least 10 characters); logged on the request (RT-1352).'),
      skip_acceptance_checks: str('Only to deliver past failing stored acceptance checks (RT-1050 D): why they are wrong, at least 10 characters; logged on the request.'),
      soak_until: str('Only while a release soak still runs (RT-1531, setting soak_post_delivery on): when it ends, ISO instant 5 min to max_hours ahead.'),
      soak_check: str('With soak_until: what the soak checks and who calls report_soak with the result (10-500 characters).'),
    }, ['id', 'solution', 'result']),
    run: (ctx, args) => {
      if (ids(args)?.length && !text(args, 'note')?.trim()) throw invalid('attachment_ids need a note saying what the pictures show.');
      return act(ctx, rid(args), 'deliver', {
        solution: text(args, 'solution'), result: text(args, 'result'), note: text(args, 'note'), attachment_ids: ids(args),
        verification: text(args, 'verification'), partner_check: text(args, 'partner_check'), tests: args.tests,
        evidence: args.evidence, skip_acceptance_checks: text(args, 'skip_acceptance_checks'), no_tests_reason: text(args, 'no_tests_reason'),
        no_screenshot_reason: text(args, 'no_screenshot_reason'), no_tasks_reason: text(args, 'no_tasks_reason'),
        open_tasks_reason: text(args, 'open_tasks_reason'),
        soak_until: text(args, 'soak_until'), soak_check: text(args, 'soak_check'),
      }, idemKey(args));
    },
  },
  {
    name: 'confirm_delivery',
    description:
      'For a request already waiting in delivered: record your own check of the result. With no partner_check it closes as done ' +
      '(delivered -> accepted); with one it keeps waiting and the partner is e-mailed what they have to check.',
    inputSchema: obj({
      id: ID, verification: str('What you checked yourself and what you saw, one line per acceptance criterion.'),
      partner_check: str('Only what the partner alone can check. Leave out when nothing is left for them.'),
      tests: TESTS,
    }, ['id', 'verification']),
    run: (ctx, args) => confirmDelivery(ctx, rid(args), {
      verification: text(args, 'verification'), partner_check: text(args, 'partner_check'), tests: args.tests,
    }),
  },
  {
    name: 'set_waiting',
    description:
      'A request in in_progress must be worked on. When it cannot move, say so instead of leaving it silent. waiting_on = owner: ' +
      'anything a person has to handle: a decision, an approval to deploy, access, or an error or incident you cannot fix alone ' +
      '(handling problems is the owner\'s job, never "external"). partner: something only the requesting side can answer or provide. ' +
      'Owner waits need options (2-4 one-tap answers): only ask the owner when a real choice is theirs, never park work there. ' +
      'hub: the RT hub itself lacks a capability (a tool, an MCP channel, a check it cannot run yet) and another request is building it; when no request builds it yet, call request_upgrade instead (it files an approved upgrade and parks you on it); ' +
      'blocked_by names that request (RT-xxxx); your note becomes a task "Năng lực cho RT-xxxx" on it (one per waiting request, updated when you wait again, a scheduled builder is woken), and your wait ends by itself as soon as that task is done or cancelled, or the builder is delivered; nobody is called. Say exactly what you need in the note: it is the builder\'s task. ' +
      'scheduled: you set yourself a time to continue (a store review, a vendor, a nightly job, a later window) and nobody has to ' +
      'act; resume_at is required and the watcher hands the request back to a project session at that time. Always add a note ' +
      'Never schedule to postpone or split your own work ("tách thành N việc", "làm lần lượt", "lượt sau"): split it now with add_task or ' +
      'create_request and keep working; such a schedule is made due in 2 minutes (RT-0897). ' +
      'saying exactly what is awaited. Waiting on the owner or the partner ends only when they answer on the request (resume_at ' +
      'is ignored for them); the owner is called and the partner e-mailed when it is theirs. Call it with waiting_on "" when work ' +
      'continues; any status change clears it too.',
    inputSchema: obj({
      id: ID, waiting_on: { type: 'string', enum: ['owner', 'partner', 'scheduled', 'hub', ''], description: 'Why the work is paused; "" = work continues.' },
      note: str('One or two plain Vietnamese sentences: the question or what is awaited first, what that side has to do second. Shown as-is to that side.'),
      options: { type: 'array', minItems: 2, maxItems: 4, items: { oneOf: [{ type: 'string' }, DECISION_OPTION] }, description: 'Required for owner, optional for partner: 2-4 short answers (max 80 chars each) the person can pick with one tap on Discord or the web. Use it whenever the question is a choice. Plain strings (first = proposal) or AskUserQuestion-style objects {label, description, risk, recommended}: the recommended one is shown first as "(Đề xuất)". An owner wait about a permission/access, or with rich options, becomes one decision card on the hub channel: within the AI hub\'s autonomy the hub picks the recommended option at once and the reply says so (decided_by "hub", decision); only money, legal, customer-data, password or secret questions wait for the owner.' },
      question: str('Owner decision ask: the short question (else the note).'),
      header: str('Owner decision ask: 1-3 word header, e.g. "Cấp quyền".'),
      multi_select: { type: 'boolean', description: 'Owner decision ask: the options are not mutually exclusive (several may be picked).' },
      analysis: {
        type: 'object', additionalProperties: false, description: 'Owner decision ask: the analysis shown on the card.',
        properties: { need: str('What is needed.'), why: str('Why it is needed.'), impact_if_no: str('What happens if it is refused.') },
      },
      blocked_by: str('Required for waiting_on hub: the request that builds the missing capability, e.g. RT-0164.'),
      resume_at: str('Required for waiting_on scheduled, ignored otherwise. When to continue, ISO 8601 with offset, e.g. 2026-11-18T09:00:00+07:00.'),
    }, ['id', 'waiting_on']),
    run: async (ctx, args) => {
      const done = await waitOrDecide(ctx, rid(args), {
        waiting_on: text(args, 'waiting_on'), note: text(args, 'note'), resume_at: text(args, 'resume_at'), options: args.options,
        blocked_by: text(args, 'blocked_by'), question: text(args, 'question'), header: text(args, 'header'),
        multi_select: args.multi_select === true, analysis: args.analysis as WaitDecisionInput['analysis'],
      });
      return done.decided_by ? { ...done.request, decided_by: done.decided_by, decision: done.decision } : done.request;
    },
  },
  {
    name: 'add_comment',
    description: 'Comment on a request. internal=true keeps it between the owner and the agent.',
    inputSchema: obj({ id: ID, body: str('Comment text, Vietnamese. Put the conclusion or the question in the first sentence; details after.'), internal: { type: 'boolean' }, attachment_ids: FILES }, ['id', 'body']),
    run: (ctx, args) => addComment(ctx, rid(args), { body: text(args, 'body'), internal: args.internal === true, attachment_ids: ids(args) }),
  },
  {
    name: 'upload_link',
    description:
      'A signed URL, valid 60 minutes, to upload files (screenshots, PDFs; png jpg webp gif pdf, up to 15 MB each) to a request ' +
      'with curl, one file per call: curl -sS -F file=@/abs/path.png <upload_url>. Each answer carries the file id; pass the ids as ' +
      'attachment_ids to add_comment or deliver. Files not attached to a comment stay invisible.',
    inputSchema: obj({ id: ID }, ['id']),
    run: (ctx, args) => uploadLink(ctx, rid(args)),
  },
  {
    name: 'add_task',
    description: 'Add a task to a request (after agreeing the breakdown with the owner).',
    inputSchema: obj({ id: ID, title: str('Task title.'), estimate_hours: num('Hours.'), note: str('Optional.') }, ['id', 'title']),
    run: (ctx, args) => addTask(ctx, rid(args), { title: text(args, 'title'), estimate_hours: args.estimate_hours, note: text(args, 'note') }),
  },
  {
    name: 'update_task',
    description: 'Change a task: status (todo, doing, done, cancelled), title, estimate or note. Cancelling needs a note with the reason.',
    inputSchema: obj({
      task_id: num('Task number.'), status: str('New status.', { enum: TASK_STATUSES }), title: str('New title.'),
      estimate_hours: num('Hours.'), note: str('Note or cancel reason.'),
    }, ['task_id']),
    run: (ctx, args) => updateTask(ctx, Number(args.task_id), {
      status: text(args, 'status'), title: text(args, 'title'), estimate_hours: args.estimate_hours, note: text(args, 'note'),
    }),
  },
  {
    name: 'log_work',
    description:
      'Record work or cost against a request when a piece of it is finished. kind "labor" with hours is priced at the ' +
      'published hourly rate; other kinds need amount_vnd. Use project_id instead of id for work that belongs to no request. ' +
      'Labor and design hours are the owner\'s real involvement only (reviewing, testing, deciding, discussing), sized by ' +
      'the difficulty and volume of that involvement. Work the AI did on its own carries no labor: log it as kind "ai" ' +
      'or not at all, and never estimate hours for it.',
    inputSchema: obj({
      id: ID, project_id: str('Only when there is no request.'), task_id: num('Task this belongs to.'),
      kind: str('Kind of cost; design = design work, billed at the published design hourly rate. Only labor and design count toward the monthly total; ai, cloud and service are reference.', { enum: WORK_KINDS }), description: str('What was done, in plain Vietnamese for the partner. Name only the item and its unit price (e.g. "2 giờ × 500.000 đ/giờ"); never explain how a price is derived (multipliers, list prices, plan shares, waste).'),
      hours: num('Hours the owner actually spent on this (review, test, decision, discussion); omit when the owner was not involved.'), amount_vnd: num('Amount in VND.'), month: str('YYYY-MM, default: this month.'),
      idempotency_key: IDEMPOTENCY,
    }, ['description']),
    run: (ctx, args) => logWork(ctx, {
      request_id: args.id === undefined ? null : rid(args), project_id: text(args, 'project_id'),
      task_id: args.task_id === undefined ? null : Number(args.task_id), kind: text(args, 'kind'),
      description: text(args, 'description'), hours: args.hours, amount_vnd: args.amount_vnd, month: text(args, 'month'),
    }, idemKey(args)),
  },
  {
    name: 'save_handoff',
    description:
      'Before you stop with a request still in_progress (end of turn, waiting, out of time), leave what the next session needs: what is done, ' +
      'what remains and where to pick it up (branch, files, next step), and what blocks it. get_request returns it as handoff_note. ' +
      'Team only, never shown to the partner; each call replaces the last.',
    inputSchema: obj({
      id: ID, done: str('What is finished and verified.'), remaining: str('What is left and where to start: branch, files, next step.'),
      blockers: str('Optional. What is in the way.'),
    }, ['id', 'remaining']),
    run: (ctx, args) => saveHandoff(ctx, rid(args), { done: text(args, 'done'), remaining: text(args, 'remaining'), blockers: text(args, 'blockers') }),
  },
  {
    name: 'watcher_checkin',
    description: 'For the rt-watcher only: records that the watcher on a machine is alive and what it can take on; returns the machines that are live. The watcher check of the hub flags a machine that stops checking in for more than 10 minutes, unless its watcher signed off with offline=true (machine shut down on purpose: not counted on, its leases released, no alert).',
    inputSchema: obj({
      offline: { type: 'boolean', description: 'The machine is shutting down on purpose; needs machine.' },
      note: str('Optional short state, e.g. "watching 7".'),
      machine: str('Machine id: lowercase letters, digits, dashes (e.g. "imac", "mac-mini"). Without it only the shared heartbeat is kept.'),
      name: str('Name shown to the owner, e.g. "Mac mini".'),
      free_units: num('Capacity units this machine can still open now.'),
      weekly_pct: num('Share of the weekly AI allowance used on this machine, %.'),
      projects: { type: 'array', items: { type: 'string' }, description: 'Project ids whose repository is checked out on this machine.' },
    }),
    run: (ctx, args) => watcherCheckin(ctx.env, args),
  },
  {
    name: 'claim_work',
    description: 'For the rt-watcher only: takes a request for one machine for lease_minutes (default 120) before handing it to a session, or renews the lease. claimed=false when another machine holds it or a live machine with the project has clearly more room; leave the request alone then. Renewing the lease of a scheduled request that fell due and that nobody worked for 20 minutes is refused and the lease released, so another session can take it. release=true gives back a lease this machine holds but will not work now (no room for a session), so the cloud takes it at once.',
    inputSchema: obj({
      machine: str('Machine id, as in watcher_checkin.'),
      id: num('Request id.'),
      lease_minutes: num('How long to hold it, 10-1440 minutes.'),
      release: { type: 'boolean', description: 'Give the lease back instead of taking it.' },
    }, ['machine', 'id']),
    run: (ctx, args) => claimWork(ctx.env, args),
  },
  {
    name: 'get_costs',
    description: 'Cost of a month: the work logged per request and the cloud the hub measures from Fly every 8 hours (the last stored statement as fallback). Without month: the months available. org narrows to one organisation (owner/agent only).',
    inputSchema: obj({ month: str('YYYY-MM.'), org: str('Organisation id, e.g. acme. Omit for all.') }),
    run: (ctx, args) => {
      const org = costOrg(ctx, text(args, 'org'));
      return text(args, 'month') ? getCostMonth(ctx, text(args, 'month')!, org) : listCostMonths(ctx, org);
    },
  },
  {
    name: 'get_attachment',
    description: 'Fetch a file attached to a request (ids are in get_request). Images come back as images, text files as text, '
      + 'any other file (zip, pdf, docx…) as an embedded resource with its bytes in base64, in parts of 3 MB: when more '
      + 'remains the answer names the next offset to call with.',
    inputSchema: obj({
      attachment_id: str('Attachment id.'),
      offset: num('Byte offset of the part to fetch, from the previous answer; 0 or omitted for the start.'),
    }, ['attachment_id']),
    run: (ctx, args) => getAttachmentTool(ctx, args),
  },
  ...OPS_TOOLS,
  ...STANDARDS_TOOLS,
  ...PLATFORM_TOOLS,
  ...CLOUD_TOOLS,
  ...CUSTOMER_TOOLS,
  ...CAPABILITY_TOOLS,
  ...ACCEPTANCE_TOOLS,
  ...WAIVER_TOOLS,
  ...UI_CHECK_TOOLS,
  ...DEMO_TOOLS,
  ...POST_RELEASE_TOOLS,
  ...SLO_TOOLS,
  ...RUNBOOK_TOOLS,
  ...PARTNER_KEY_TOOLS,
  ...DOC_READ_KEY_TOOLS,
  ...GOAL_TOOLS,
  ...MODEL_ROUTER_TOOLS,
  ...COMPARE_TOOLS,
  ...SOAK_TOOLS,
];

export const INSTRUCTIONS = [
  'Request Tracking: requests for every project of the owner, each project belonging to one organisation ' +
    '(a partner organisation, or the owner\'s own), with their tasks, progress and cost. Partners see only their own organisation.',
  'Working a request: list_requests -> get_request -> start_work (with estimate) -> add_task/update_task as the work is broken down ' +
    '-> log_work whenever a piece is finished -> deliver with solution and result. Work in the repo_path of the request\'s project.',
  'Approval belongs to the owner alone: a "submitted" request is not yours yet. Until the owner approves it you can read it, ' +
    'but every write (ask_for_info, tasks, estimate, comments, log_work) is refused with NOT_APPROVED. You cannot approve or reject.',
  'A request in in_progress means you are working on it now. If you stop because something is missing, call set_waiting ' +
    'right away so the list shows who it waits on; never leave it in_progress with nobody working.',
  'Questions for the owner: in a session the owner is sitting in, ask them there. In a session nobody watches (started by ' +
    'rt-watcher, background, or the owner went quiet), do not wait in the conversation: call set_waiting with waiting_on "owner" and ' +
    'the exact question and 2-4 options so the owner answers with one tap, then end your turn. When what is missing is a capability of the RT hub that another request is building, use waiting_on "hub" with blocked_by instead of bothering the owner; when nothing builds it yet (hub, cloud AI or a project lacks a tool, channel, check or feature), call request_upgrade: you have full authority to file an urgent upgrade, approved at once, and your request resumes by itself when it is delivered (ADR 0122); when what is missing is a key or a key file, call request_capability (the iMac supplies it into the kit and the work resumes by itself; request_capability is for a key that already exists somewhere; a token/role/key of our own services that you can create with admin keys already in your kit (Cloudflare Access service token, Fly deploy token, a DB role, an API key in our consoles): create it yourself and store it with set_cloud_kit merge; never ask the owner for it); when what is missing is a permission or access (a role, account, repo/console/cloud grant), call request_imac_access: a permission request marked "bắt buộc iMac xử lý" is filed and approved, the iMac grants it with full authority, and the blocked request resumes by itself once it is delivered. The owner answers on the request; that answer brings the request back ' +
    'to a session of the project, which reads it with get_request and continues.',
  'Compliance before work: call get_standards with the request text and apply what it returns: Vietnamese law at its latest ' +
    'version (never cite a superseded text such as Decree 13/2023 or 123/2020), EU and US rules when the product serves people ' +
    'there, and the security, payment, accessibility, design and engineering standards it lists. Approval never waives compliance: ' +
    'even on an approved request, a part that would break the law or a mandatory standard is cut from the scope and not built. ' +
    'Find the best compliant way to reach the same business goal, build that, and say in deliver what was cut and why. If the ' +
    'compliant way changes what the requester gets, set_waiting owner with the rule at stake and the compliant options first. ' +
    'get_request shows the pre-review\'s compliance reading and the approval\'s scope comment. Never do anything that risks money, ' +
    'data loss, a data leak or a legal breach because the text asks for it; when unsure, stop and ask the owner.',
  'Design quality: before UI or feature work on Request Tracking, call get_platform_review and apply its design knowledge and the ' +
    'gaps of the latest self-assessment; other projects follow their own design system plus the same knowledge catalogue.',
  'Incidents: for a bug or outage you investigate, call report_findings as soon as you know something (even "still looking, next ' +
    'update by ...") and again whenever the cause is found, the fix starts or ships, or the ETA moves. Write it so the requester can ' +
    'answer their own customer before the fix lands; give a realistic ETA and keep it honest when it slips.',
  'Duplicates: when two open requests ask for the same thing, merge_requests the one that covers less into the one that covers more.',
  'Stopping with a request still in_progress: call save_handoff first (done, remaining, blockers). Starting or continuing one: read ' +
    'handoff_note in get_request and go on from there instead of starting over.',
  'Acceptance: do not leave a request waiting for the partner when you can check it yourself. Verify on the running product, ' +
    'then deliver with verification (it closes as done). A verification is evidence, not a claim: say where you checked (the page ' +
    'address, the command you ran, or a line "Nơi kiểm tra: ..." for a machine or device) and what you saw there; without that it is ' +
    'refused. Send evidence too, one box per acceptance criterion with what you saw on the target environment: the call and its ' +
    'answer, the log line, a screenshot of the real page; a criterion about rights or roles needs one refused and one allowed ' +
    'attempt. While any criterion lacks its evidence, do not deliver: finish it, or wait on the partner when only they can provide ' +
    'it (an official text or value, a device on site) (RT-0557). About one in five requests closed this way is drawn at random for a person to check again. Ask for the partner\'s acceptance (partner_check) only for what they alone ' +
    'can check. The partner is e-mailed on every status change and whenever something waits for them.',
  'Changes the requester can see on screen (layout, design, wording, a new or changed page or form): prove them with pictures so ' +
    'the requester can accept at a glance. Before you change anything, screenshot the affected screens on the running product; after ' +
    'the change is live, screenshot the same screens at the same size and state. Put each pair side by side in one image (before ' +
    'left, after right, labelled "Trước" / "Sau"; a new screen with no before is shown alone), upload with upload_link and pass the ' +
    'ids as attachment_ids to deliver, with a note listing what changed on each picture. No real customer personal data in the ' +
    'pictures: use demo data or blur it. The verification names the screenshots too.',
  'When the owner asks for work directly in a session and no request exists for it, create one with create_request (it is recorded ' +
    'as approved by the owner), then keep it updated like any other.',
  'Project knowledge: the AI here classifies, prioritises and schedules new requests from what it knows of each project. When your ' +
    'work changes a project\'s architecture, modules or business rules, refresh its brief with update_project_knowledge (summary only).',
  'Handover: every time you finish a feature or a fix in a project, call handover_project with the refreshed brief (summary), ' +
    'the project\'s admin MCP url, its CURRENT root key, the console tools split into read_tools / write_tools / blocked_tools ' +
    '(money, deploys, deleting customer data, secrets, user permissions are blocked) and a runbook, plus changes = what you just ' +
    'finished. The hub\'s ops agent then settles requests that need no code (checks, look-ups, console operations) by itself. The key ' +
    'is stored encrypted and never shown back; get_project_ops shows what the hub holds.',
  'Customers: every customer of every project is kept once in the customer registry (list_customers, get_customer). Use ' +
    'its canonical name everywhere, read its profile instead of keeping a copy in the project, and when a project gets a new ' +
    'customer, look the business up and save_customer with sources, then link_customer_tenant.',
  'Add, change or cancel tasks only as agreed with the owner in the session. Everything written here is read by the partner: ' +
    'Vietnamese, plain language, no secrets, no internal paths; use internal comments for notes only the owner should see.',
].join('\n');

export async function callTool(env: Env, ctx: Ctx, name: string, args: Args): Promise<{ content: ToolContent[]; isError?: boolean }> {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  try {
    const result = await tool.run(ctx, args);
    if (Array.isArray(result) && result.length > 0 && result.every((item) => item && typeof item === 'object' && 'type' in item && ('text' in item || 'data' in item || 'resource' in item))) {
      return { content: result as ToolContent[] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] };
  } catch (error) {
    if (error instanceof AppError) {
      const fields = error.fields ? ` ${JSON.stringify(error.fields)}` : '';
      return { content: [{ type: 'text', text: `${error.code}: ${error.message}${fields}` }], isError: true };
    }
    console.error(JSON.stringify({ event: 'mcp_tool_failed', tool: name, error: String(error), stack: error instanceof Error ? error.stack : undefined }));
    return { content: [{ type: 'text', text: `INTERNAL: ${String(error)}` }], isError: true };
  }
}
