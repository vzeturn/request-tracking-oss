import { parseRequestCode } from '../shared';
import { recordAnomaly } from '../services/aiAnomaly';
import { isDevPhase } from '../services/devPhase';
import { assertNotPaused } from '../services/autonomyPause';
import { AppError, forbidden, type Actor, type Env } from '../env';
import type { Ctx } from '../services/context';
import { checkCloudPass, cloudSecrets, secretNames } from '../services/cloudPass';
import { expiryWarnings } from '../services/kitExpiry';
import { askStepUp, claimStepUp, needsStepUp } from '../services/cloudStepUp';
import { keepCloudClaim } from '../services/cloudDispatch';
import { declareScope } from '../services/workScopes';
import { deliverBlock, recordReview } from '../services/batches';
import { riskDeliverGap } from '../services/projectRisk';
import { gateOf } from '../services/workRouting';
import { PARKING_TOOLS, settleFromWait, settleOutcome } from '../services/outcomeLedger';
import { cloudDeliverGap, effortStart, recordEffort } from '../services/cloudQuality';
import { CLOUD_PASS_ACTOR_ID } from '../services/deliverProof';
import { TOOLS, callTool } from './tools';
import { AI_ASSIST_TOOL, callAiAssist } from './aiAssistTool';
import { GIT_TOOL, callGitRelay } from './gitRelayTool';
import { ALERT_TOOLS, callAlertTool } from './inspectAlerts';

/**
 * `/mcp/cloud` (RT-0253, ADR 0044): the door of a Claude cloud session. Its bearer is a pass for one request; it may
 * read that request, keep its tasks and progress current, comment, upload proof, save a handoff, read the project's
 * cloud kit, and finish the request itself: wait on the owner for a decision or deploy approval, or deliver with
 * verification. Since RT-0296 it also hands its own project over to the hub (handover_project) and keeps that
 * project's brief current, so a finished feature no longer waits for a machine. Since RT-0416 it may also look across
 * projects and open follow-up requests anywhere (list_projects, list_requests, create_request), read any request and
 * comment on it, so a dependency in another project no longer stalls the session. Changing another request's tasks,
 * progress or status, costs and labor stay with that request's own session, the watcher and the owner. Since RT-0443 it
 * reads the customer registry and ties its own project's tenants to customers (link_customer_tenant); creating or
 * editing customer profiles (save_customer) stays with the owner and the iMac. Since RT-0451 the pass carries the iMac's
 * full authority: every iMac tool, any request, any project, any project's kit (only the watcher's lane mechanics and
 * log_work stay closed). Since RT-0514 (owner's choice, ADR 0078) the pass reads only its own project's kit, and the
 * calls that widen or keep access (set_approval_policy, set_cloud_kit, handover_project of the console channel,
 * request_capability) wait for the owner's one-tap confirmation and then run once through run_step_up. Since RT-0600
 * (ADR 0092) it may hand side jobs on text it already has to the hub AI (ai_assist), within that tool's own day cap.
 */

/** The request a tool call acts on: its `id` argument when it names one, else the pass's own request (RT-1043). */
const targetOf = (args: Record<string, unknown>, own: number): number => parseRequestCode(String(args.id ?? '')) ?? own;

export const CLOUD_AGENT: Actor = { kind: 'agent', id: CLOUD_PASS_ACTOR_ID, name: 'AI (cloud)', source: 'mcp' };
/**
 * RT-0451 (owner 2026-11-21): a cloud session has the iMac's full authority, so every tool of the iMac's MCP is open, for
 * any request and any project. Closed are only the watcher's own lane mechanics (passes, check-ins, claims) and log_work
 * (sessions never log labor; the watcher logs it, and deliver does not ask a cloud pass for it: deliverProof.ts).
 */
const DENIED = ['cloud_pass', 'watcher_checkin', 'claim_work', 'log_work', 'set_autonomy_pause', 'delete_verifier', 'set_synthetic_probe', 'set_project_slo', 'set_ui_baseline', 'confirm_rollback', 'set_project_demo'];
const allowed = (name: string): boolean => !DENIED.includes(name) && TOOLS.some((tool) => tool.name === name);

const SECRETS_TOOL = {
  name: 'cloud_secrets',
  description: 'Secrets of this request\'s project\'s cloud kit as {NAME: value}. Pass names with only the keys this step needs ' +
    '(RT-1067): you get just those plus missing (names the kit lacks); without names you get the whole kit, so do that only to ' +
    'learn which keys exist and never echo the result. Only that kit (RT-0514): another ' +
    'project\'s key goes through request_capability, which the owner confirms; during the development phase (RT-1065) ' +
    'project_id may name another project, whose kit is then read and logged. Never print, commit or put them in a comment, PR or log.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      project_id: { type: 'string', description: 'Optional; this request\'s project, or another one during the development phase (RT-1065).' },
      names: { type: 'array', items: { type: 'string' }, maxItems: 60, description: 'Kit key names to return (recommended); omit for the whole kit.' },
    },
  },
};

const RUN_STEP_UP_TOOL = {
  name: 'run_step_up',
  description: 'Runs, once, a call the owner confirmed (RT-0514). set_approval_policy, set_cloud_kit, request_capability and a ' +
    'handover_project that changes the console channel answer STEP_UP_REQUIRED with a step_up_id: the request then waits on ' +
    'the owner; save_handoff and end your turn. When it comes back and the owner chose "Cho phép #<id>", call this with that ' +
    'id (the hub kept the exact arguments). "Từ chối #<id>" means do not retry.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['step_up_id'],
    properties: { step_up_id: { type: 'integer', minimum: 1 } },
  },
};

/** RT-0514: a pass pulls only its own project's kit through get_cloud_kit too. */
async function ownProject(env: Env, requestId: number): Promise<string> {
  const row = await env.DB.prepare('SELECT project_id FROM requests WHERE id = ?').bind(requestId).first<{ project_id: string }>();
  return row?.project_id ?? '';
}

const SCOPE_TOOL = {
  name: 'declare_scope',
  description: 'Call once you know which files you will change and before the first edit (again if the set grows). paths: ' +
    'repo-relative files or folders, e.g. ["web/src/console", "src/Platform/PlatformTenants.cs"]; leave out CHANGELOG.md. ' +
    'Other cloud sessions may work this project at the same time. conflict=false: go on, and stay inside these paths. ' +
    'conflict=true: another session already changes the same files; this request now waits for that one and resumes by ' +
    'itself when it is delivered; this pass is closed, so stop work on it (no commit, no PR) and ask the hub for the next request.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['paths'],
    properties: { paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 60 } },
  },
};

const REVIEW_TOOL = {
  name: 'record_review',
  description: 'Lead sessions (RT-0362): record one independent review round of this request. verdict "pass" or "fail"; ' +
    `rounds = this round's number (1 for the first review); reviewer = the reviewing model; findings = what failed (required on fail). ` +
    'A request of a batch can be delivered only after a passing review. A fail is yours to fix: fix and review again; an `escalate` answer (after dispatch_tuning.review_rounds_before_owner failed rounds, default 3) means change approach, not ask the owner; ' +
    'park it for the owner only when the answer carries park_for_owner (twice that many failed rounds).',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['verdict', 'rounds'],
    properties: {
      verdict: { type: 'string', enum: ['pass', 'fail'] }, rounds: { type: 'integer', minimum: 1, maximum: 20 },
      reviewer: { type: 'string' }, findings: { type: 'string' },
      implementer_model: { type: 'string', description: 'RT-0670: the model that wrote the code (e.g. "sonnet", "opus").' },
    },
  },
};

interface RpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
const ok = (id: RpcMessage['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });
const fail = (id: RpcMessage['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const errorText = (error: unknown) => ({
  content: [{ type: 'text', text: error instanceof AppError ? `${error.code}: ${error.message}` : `INTERNAL: ${String(error)}` }], isError: true,
});

/** Access log (RT-0417): one event on the request for every file a pass read. */
async function logAttachmentRead(env: Env, attachmentId: string): Promise<void> {
  const file = await env.DB.prepare('SELECT filename, request_id FROM attachments WHERE id = ?')
    .bind(attachmentId).first<{ filename: string; request_id: number }>();
  if (!file) return;
  await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', 'attachment_read', ?, ?)")
    .bind(file.request_id, CLOUD_AGENT.name, `${file.filename} (${attachmentId})`, new Date().toISOString()).run();
}

async function handle(env: Env, ctx: Ctx, requestId: number, message: RpcMessage): Promise<unknown | null> {
  if (message.id === undefined || message.id === null) return null;
  switch (message.method) {
    case 'initialize':
      return ok(message.id, {
        protocolVersion: String(message.params?.protocolVersion ?? '2025-06-18'),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'request-tracking-cloud', title: 'Request Tracking (cloud pass)', version: '1.0.0' },
        instructions: `Pass for request ${requestId} only. Keep its tasks and progress current as you work, then deliver it with verification ` +
          '(or set_waiting owner when a decision or deploy approval is needed); the watcher takes it back when nothing moves for a while.',
      });
    case 'ping':
      return ok(message.id, {});
    case 'tools/list':
      return ok(message.id, {
        tools: [
          ...TOOLS.filter((tool) => allowed(tool.name)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          SECRETS_TOOL,
          RUN_STEP_UP_TOOL,
          SCOPE_TOOL,
          REVIEW_TOOL,
          AI_ASSIST_TOOL,
          GIT_TOOL,
          ...ALERT_TOOLS, // RT-0731 (owner 2026-11-24): read-only list of a project's active alerts
        ],
      });
    case 'tools/call': {
      const name = String(message.params?.name ?? '');
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      if (name === 'alert_list') {
        try {
          const alerts = await callAlertTool(env, name, args);
          if (alerts) return ok(message.id, alerts);
        } catch (error) {
          return ok(message.id, errorText(error));
        }
      }
      if (name === SECRETS_TOOL.name) {
        try {
          const secrets = await cloudSecrets(env, requestId, String(args.project_id ?? ''), secretNames(args.names));
          // RT-1083: keys of the kit the expiry ledger sees revoked, gone or expiring, so a session knows before it trips on one.
          const warnings = await expiryWarnings(env, String(args.project_id ?? '') || await ownProject(env, requestId));
          return ok(message.id, { content: [{ type: 'text', text: JSON.stringify(warnings.length ? { ...secrets, expiry_warnings: warnings } : secrets) }] });
        } catch (error) {
          console.error(JSON.stringify({ event: 'cloud_kit_failed', request_id: requestId, error: String(error) }));
          return ok(message.id, errorText(error));
        }
      }
      if (name === SCOPE_TOOL.name) {
        try {
          return ok(message.id, { content: [{ type: 'text', text: JSON.stringify(await declareScope(ctx, requestId, args.paths)) }] });
        } catch (error) {
          return ok(message.id, errorText(error));
        }
      }
      if (name === REVIEW_TOOL.name) {
        try {
          return ok(message.id, { content: [{ type: 'text', text: JSON.stringify(await recordReview(ctx, requestId, args)) }] });
        } catch (error) {
          return ok(message.id, errorText(error));
        }
      }
      if (name === GIT_TOOL.name) {
        try {
          return ok(message.id, { content: [{ type: 'text', text: JSON.stringify(await callGitRelay(env, args)) }] });
        } catch (error) {
          console.error(JSON.stringify({ event: 'git_relay_failed', request_id: requestId, error: String(error) }));
          return ok(message.id, errorText(error));
        }
      }
      if (name === AI_ASSIST_TOOL.name) {
        try {
          return ok(message.id, { content: [{ type: 'text', text: JSON.stringify(await callAiAssist(env, requestId, args)) }] });
        } catch (error) {
          console.error(JSON.stringify({ event: 'ai_assist_failed', request_id: requestId, error: String(error) }));
          return ok(message.id, errorText(error));
        }
      }
      let started: string | null = null;
      if (name === 'deliver') {
        const block = (await deliverBlock(env, requestId)) || cloudDeliverGap(args, await gateOf(env, requestId)) || (await riskDeliverGap(env, requestId, args));
        if (block) return ok(message.id, errorText(forbidden(block)));
        started = await effortStart(env, requestId);
      }
      if (name === RUN_STEP_UP_TOOL.name) {
        try {
          const confirmed = await claimStepUp(ctx, requestId, args.step_up_id);
          const done = await callTool(env, ctx, confirmed.tool, confirmed.args);
          if (PARKING_TOOLS.has(confirmed.tool) && !done.isError) await settleFromWait(env, targetOf(confirmed.args, requestId), Date.now());
          return ok(message.id, done);
        } catch (error) {
          return ok(message.id, errorText(error));
        }
      }
      if (!allowed(name)) return ok(message.id, errorText(forbidden(`${name} is not open to a cloud pass.`)));
      if (name === 'get_cloud_kit' && args.action === 'pull' && String(args.project_id ?? '') !== await ownProject(env, requestId)
        && !(await isDevPhase(env))) {
        const asked = String(args.project_id ?? '');
        console.warn(JSON.stringify({ event: 'cloud_kit_cross_project_refused', request_id: requestId, project_id: asked, via: 'pull' }));
        try {
          await recordAnomaly(env, 'kit_cross_project', `RT-${String(requestId).padStart(4, '0')} (pull) đòi kit của ${asked}`, Date.now());
        } catch (error) {
          // the refusal below must still reach the caller; the failure is logged, not swallowed
          console.warn(JSON.stringify({ event: 'cloud_kit_anomaly_record_failed', request_id: requestId, error: String(error) }));
        }
        return ok(message.id, errorText(forbidden('A cloud pass pulls only its own project\'s kit (RT-0514); use request_capability.')));
      }
      if (needsStepUp(name, args)) {
        try {
          const asked = await askStepUp(ctx, requestId, name, args);
          if (asked.auto_allowed) {
            // Owner mode: confirmed in advance, run it now.
            const confirmed = await claimStepUp(ctx, requestId, asked.step_up_id);
            const done = await callTool(env, ctx, confirmed.tool, confirmed.args);
            if (PARKING_TOOLS.has(confirmed.tool) && !done.isError) await settleFromWait(env, targetOf(confirmed.args, requestId), Date.now());
            return ok(message.id, done);
          }
          await settleFromWait(env, requestId, Date.now()); // RT-1043: the step-up parked the request on the owner
          return ok(message.id, {
            content: [{ type: 'text', text: `STEP_UP_REQUIRED: ${JSON.stringify(asked)}. Not run yet: the owner confirms it with one tap ` +
              `("Cho phép #${asked.step_up_id}"). save_handoff and end your turn; when the request comes back, call run_step_up ` +
              `{"step_up_id": ${asked.step_up_id}} (do not call ${name} again).` }],
            isError: true,
          });
        } catch (error) {
          return ok(message.id, errorText(error));
        }
      }
      const result = await callTool(env, ctx, name, args);
      if (name === 'deliver' && !result.isError) await recordEffort(env, requestId, started);
      if (!result.isError && (name === 'deliver' || (name === 'set_waiting' && args.waiting_on))) { // waiting_on '' = work continues // RT-1043: the session's hand-over ends here
        await settleOutcome(env, targetOf(args, requestId), name === 'deliver' ? 'delivered' : args.waiting_on === 'owner' ? 'waiting_owner' : 'parked', Date.now());
      }
      if (PARKING_TOOLS.has(name) && !result.isError) await settleFromWait(env, targetOf(args, requestId), Date.now());
      if (name === 'get_attachment' && !result.isError) await logAttachmentRead(env, String(args.attachment_id ?? ''));
      return ok(message.id, result);
    }
    default:
      return fail(message.id, -32601, `Method not found: ${message.method}`);
  }
}

export async function handleCloudMcp(env: Env, request: Request, defer: (work: Promise<unknown>) => void): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1] ?? '';
  let requestId: number;
  try {
    requestId = await checkCloudPass(env, token);
    await assertNotPaused(env);
    await keepCloudClaim(env, requestId, Date.now());
  } catch (error) {
    if (error instanceof AppError) return Response.json({ code: error.code, message: error.message }, { status: error.status });
    throw error;
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(fail(null, -32700, 'Parse error'), { status: 400 });
  }
  const ctx: Ctx = { env, actor: CLOUD_AGENT, defer };
  if (Array.isArray(body)) {
    const replies = [];
    for (const message of body) replies.push(await handle(env, ctx, requestId, message as RpcMessage));
    const sent = replies.filter((reply) => reply !== null);
    return sent.length ? Response.json(sent) : new Response(null, { status: 202 });
  }
  const reply = await handle(env, ctx, requestId, body as RpcMessage);
  return reply === null ? new Response(null, { status: 202 }) : Response.json(reply);
}
