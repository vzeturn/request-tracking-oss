import { forbidden, invalid } from '../env';
import { parseRequestCode } from '../shared';
import type { Ctx } from '../services/context';
import { requestImacAccess } from '../services/imacAccess';
import { requestUpgrade, setUpgradePolicy } from '../services/capabilityUpgrade';
import { DECISION_OPTION } from './decisionSchema';
import { setRequiresImac } from '../services/requests';
import { setUnblocker } from '../services/unblocker';
import { deleteVerifier, listVerifiers, upsertVerifier } from '../services/verifiers';
import { runVerifierTool } from '../services/verifierRun';
import { partnerCheckReport } from '../services/partnerCheckReport';
import { verificationMetrics } from '../services/verificationMetrics';
import { listCapabilityNeeds, requestCapabilities, resolveCapabilityNeed, type NeedStatus } from '../services/capabilityNeeds';

/** Capability supply for every project (see services/capabilityNeeds.ts); merged into TOOLS in tools.ts. */

type Args = Record<string, unknown>;
interface CapabilityTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

export const CAPABILITY_TOOLS: CapabilityTool[] = [
  {
    name: 'request_upgrade',
    description:
      'The work stalls because the RT hub, the cloud AI sessions or a project LACKS A CAPABILITY (a tool, an MCP channel or ' +
      'console operation, a check it cannot run, an integration, a missing feature the work depends on) that no kit, key or ' +
      'permission gives. You have full authority to file the upgrade yourself (ADR 0122): target "hub" or "cloud" (built on ' +
      'request-tracking) or "project" (project_id, default the blocked request\'s project). The upgrade request is approved at ' +
      'once, urgent/high and marked "Gỡ chặn"; an open request with the same title is reused. With id (the blocked request) it ' +
      'waits on the hub with the upgrade as blocker and resumes by itself when the upgrade is delivered; save a handoff and stop. ' +
      'Without id it only files the upgrade (a gap you noticed). Money, legal, secrets, destructive operations, physical steps or ' +
      'autonomy paused, a switched-off policy or the daily cap file it held for the owner instead (result approved=false, reason). ' +
      'Use this instead of set_waiting hub without blocked_by. Keys: request_capability; permissions: request_imac_access.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['target', 'missing', 'why'],
      properties: {
        id: { type: 'string', description: 'The blocked request, e.g. "RT-0012" (optional).' },
        target: { type: 'string', enum: ['hub', 'cloud', 'project'], description: 'Whose capability is missing.' },
        project_id: { type: 'string', description: 'With target "project": the project that must build it.' },
        missing: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' }, description: 'Each missing capability, concrete.' },
        why: { type: 'string', description: 'What the work needs it for and what failed (no secrets).' },
        priority: { type: 'string', enum: ['normal', 'high', 'urgent'], description: 'Default: the blocked request\'s priority, else urgent (never below high).' },
      },
    },
    run: (ctx, args) => {
      let id: number | null = null;
      if (args.id !== undefined && args.id !== '') {
        id = parseRequestCode(String(args.id));
        if (id === null) throw invalid('id must be a request code such as RT-0012.');
      }
      return requestUpgrade(ctx, id, args);
    },
  },
  {
    name: 'list_verifiers',
    description:
      'Registry of automated verifiers per partner_check group (RT-1050, ADR 0124). Groups: 1 peripherals, 2 mobile app on a real ' +
      'device, 3 email to inbox, 4 on-prem Windows install, 5 reconcile vs legacy system, 6 UI/design review, 7 third-party gateway ' +
      '(VNPT/MISA), 8 MFA/Access login. Without partner_group lists all.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { partner_group: { type: 'integer', minimum: 1, maximum: 8 } } },
    run: (ctx, args) => listVerifiers(ctx, args),
  },
  {
    name: 'partner_check_report',
    description:
      'Measure the partner_check texts delivered in the last days (default 30), classified into the eight verifier groups, with the ' +
      'verifier coverage of each group and the owner waits in the same window (RT-1048, ADR 0126). Owner/agent only; read-only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { days: { type: 'integer', minimum: 1, maximum: 120 } } },
    run: (ctx, args) => partnerCheckReport(ctx, typeof args.days === 'number' ? args.days : undefined),
  },
  {
    name: 'verification_metrics',
    description:
      'Autonomous-testing board over the last days (default 30): % of partner_checks a verifier could run, % of deliveries closed ' +
      'without any person, and defects that escaped acceptance (RT-1050 G, ADR 0130). Owner/agent only; read-only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { days: { type: 'integer', minimum: 1, maximum: 120 } } },
    run: (ctx, args) => verificationMetrics(ctx, typeof args.days === 'number' ? args.days : undefined),
  },
  {
    name: 'upsert_verifier',
    description:
      'Declare or replace a verifier (owner/agent only) for a partner_check group, keyed by (partner_group, name): project, ' +
      'invocation mcp|http|dl-agent with target (http needs an https URL), and the evidence kinds it returns (image|log|metric|hash).',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['partner_group', 'name', 'project', 'invocation', 'target', 'evidence_kinds'],
      properties: {
        partner_group: { type: 'integer', minimum: 1, maximum: 8 },
        name: { type: 'string', maxLength: 80 },
        project: { type: 'string', description: 'Project id that owns the verifier.' },
        invocation: { type: 'string', enum: ['mcp', 'http', 'dl-agent'] },
        target: { type: 'string', maxLength: 300, description: 'MCP tool, https URL or dl-agent job name.' },
        evidence_kinds: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', enum: ['image', 'log', 'metric', 'hash'] } },
      },
    },
    run: (ctx, args) => upsertVerifier(ctx, args),
  },
  {
    name: 'run_verifier',
    description:
      'Run the registered http verifier(s) of a project and partner_check group from the hub and return the evidence (status, ' +
      'latency, body sha256) (RT-1050 B). deliver runs them by itself; use this to check one before delivering. mcp and dl-agent ' +
      'verifiers are reported not runnable: call them yourself as the registry says. Owner/agent only.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['partner_group', 'project'],
      properties: { partner_group: { type: 'integer', minimum: 1, maximum: 8 }, project: { type: 'string' }, name: { type: 'string', maxLength: 80 } },
    },
    run: (ctx, args) => {
      if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
      return runVerifierTool(ctx.env, args);
    },
  },
  {
    name: 'delete_verifier',
    description: 'Remove a verifier from the registry (owner/agent only), by partner_group and name.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['partner_group', 'name'],
      properties: { partner_group: { type: 'integer', minimum: 1, maximum: 8 }, name: { type: 'string', maxLength: 80 } },
    },
    run: (ctx, args) => deleteVerifier(ctx, args),
  },
  {
    name: 'set_upgrade_policy',
    description:
      'Policy of capability upgrades the hub AI approves itself (ADR 0122). With no field, read it. enabled (bool, default true): ' +
      'self-approval on/off; daily_cap (0-200, default 20): self-approved upgrades per rolling 24 hours before new ones wait for ' +
      'the owner. null resets a field. Takes effect at once, no deploy.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { enabled: { type: ['boolean', 'null'] }, daily_cap: { type: ['integer', 'null'], minimum: 0, maximum: 200 } },
    },
    run: (ctx, args) => setUpgradePolicy(ctx, args),
  },
  {
    name: 'request_capability',
    description:
      'The work lacks a key or a key file that cloud_secrets / the kit bundle does not have (a signing keystore, an API or ' +
      'product key, an ops token). Name each one instead of parking the request on a person: kind "secret" (NAME in upper ' +
      'snake case, added to the kit) or "file" (path inside the kit bundle SECRETS_BUNDLE_TGZ_B64, e.g. ' +
      'repo/guest-app/android/upload-keystore.jks), why it is needed, and a hint where it lives (iMac path, app, console). ' +
      'A name another project\'s kit already holds (or NAME_<PROJECT> = NAME of that kit) is copied into this kit at once (result supplied, waiting_on ""): read cloud_secrets again and go on. Otherwise the request waits on the hub and the iMac supplies it, or, when no watcher runs, the owner is asked. ' +
      'A need no source has goes back to the AI on the iMac to create (ADR 0121), not to the owner. ' +
      'request_capability is for a key that already exists somewhere; a token/role/key of our own services that you can create with admin keys already in your kit (Cloudflare Access service token, Fly deploy token, a DB role, an API key in our consoles): create it yourself and store it with set_cloud_kit merge; never ask the owner for it. ' +
      'Save a handoff and stop after calling it. Never put a value here.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'items'],
      properties: {
        id: { type: 'string', description: 'Request code, e.g. "RT-0012".' },
        items: {
          type: 'array', minItems: 1, maxItems: 10,
          items: {
            type: 'object', additionalProperties: false, required: ['kind', 'name', 'why'],
            properties: {
              kind: { type: 'string', enum: ['secret', 'file'] },
              name: { type: 'string', description: 'Secret NAME, or the file path inside the kit bundle.' },
              why: { type: 'string', description: 'What the work needs it for.' },
              hint: { type: 'string', description: 'Where it lives or how to get it (iMac path, console, app); never the value.' },
            },
          },
        },
      },
    },
    run: (ctx, args) => {
      const id = parseRequestCode(String(args.id ?? ''));
      if (id === null) throw invalid('id must be a request code such as RT-0012.');
      return requestCapabilities(ctx, id, args.items);
    },
  },
  {
    name: 'request_imac_access',
    description:
      'The work is blocked by a missing PERMISSION or ACCESS that is not a key in the kit (a role or account, a console or ' +
      'repo grant, a cloud permission) and you cannot grant it yourself with the kits (cloud_secrets/get_cloud_kit of any ' +
      'project). Do not ask the owner: this files a permission request on the project that manages it (project_id, default ' +
      'the request\'s own), approved at once; the iMac or a cloud session (same full authority, RT-0451) grants and ' +
      'finishes it. physical=true only when it needs the physical iMac (macOS/Xcode, a sign-in bound to the owner\'s ' +
      'device): then it is marked "bắt buộc iMac xử lý". Your request then waits on the hub ' +
      'with it as blocker and resumes by itself when it is delivered. Save a handoff and stop after calling it. For a ' +
      'missing key or key file use request_capability instead. Never put a secret value here.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'missing', 'why'],
      properties: {
        id: { type: 'string', description: 'The blocked request, e.g. "RT-0012".' },
        missing: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' }, description: 'Each permission or access that is missing.' },
        why: { type: 'string', description: 'What the work needs it for and what failed (error text without secrets).' },
        project_id: { type: 'string', description: 'Project that manages the resource, when not the blocked request\'s project.' },
        physical: { type: 'boolean', description: 'Needs the physical iMac (default false).' },
        options: {
          type: 'array', minItems: 2, maxItems: 4, items: DECISION_OPTION,
          description: 'Optional AskUserQuestion-style options for the decision card (default: grant org-wide (Đề xuất) / this project only / refuse). value grant_org, grant_project or refuse says what picking it does.',
        },
      },
    },
    run: (ctx, args) => {
      const id = parseRequestCode(String(args.id ?? ''));
      if (id === null) throw invalid('id must be a request code such as RT-0012.');
      return requestImacAccess(ctx, id, args);
    },
  },
  {
    name: 'set_requires_imac',
    description:
      'Mark a request "bắt buộc iMac xử lý" (requires_imac true) so only the iMac works it: the hub ops agent and the ' +
      'cloud skip it and drop a cloud claim; or clear the mark (false). RT-1072: true only for work that needs a real machine ' +
      '(macOS/Xcode/iOS simulator, hotel devices or LAN, owner device login); anything else the cloud does with a key, permission or upgrade from the hub.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'requires_imac'],
      properties: { id: { type: 'string' }, requires_imac: { type: 'boolean' } },
    },
    run: (ctx, args) => {
      const id = parseRequestCode(String(args.id ?? ''));
      if (id === null) throw invalid('id must be a request code such as RT-0012.');
      return setRequiresImac(ctx, id, { requires_imac: args.requires_imac });
    },
  },
  {
    name: 'set_unblocker',
    description:
      'Mark a request "Gỡ chặn" (unblocker true): it unblocks other work, so the cloud dispatcher and the iMac watcher take ' +
      'it before every other request whatever its priority. The hub marks grants and requests others wait on by itself; ' +
      'false clears the mark and the hub never re-marks that request.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'unblocker'],
      properties: { id: { type: 'string' }, unblocker: { type: 'boolean' } },
    },
    run: (ctx, args) => {
      const id = parseRequestCode(String(args.id ?? ''));
      if (id === null) throw invalid('id must be a request code such as RT-0012.');
      return setUnblocker(ctx, id, { unblocker: args.unblocker });
    },
  },
  {
    name: 'capability_needs',
    description: 'Capability needs of every project (default the open ones, oldest first), for the iMac supplier or the owner.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['open', 'supplied', 'unavailable'] },
        limit: { type: 'number' },
      },
    },
    run: (ctx, args) => listCapabilityNeeds(ctx, (args.status as NeedStatus | undefined) ?? 'open', Number(args.limit ?? 100)),
  },
  {
    name: 'resolve_capability_need',
    description:
      'Close one capability need: "supplied" once it is in the project\'s cloud kit (the request resumes when none is left ' +
      'open), "unavailable" when no source has it (the request moves to the iMac and resumes in two minutes for the AI to ' +
      'create it with the admin keys it holds, ADR 0121; only the same need unavailable a second time asks the owner). ' +
      'note: where it came from, never the value.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['need_id', 'outcome'],
      properties: {
        need_id: { type: 'number' },
        outcome: { type: 'string', enum: ['supplied', 'unavailable'] },
        note: { type: 'string' },
      },
    },
    run: (ctx, args) => resolveCapabilityNeed(ctx, Number(args.need_id), args.outcome, args.note),
  },
];
