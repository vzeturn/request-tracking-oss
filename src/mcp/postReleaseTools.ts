import { forbidden } from '../env';
import type { Ctx } from '../services/context';
import { confirmRollback, DEFAULT_WINDOW_MINUTES, parseId, runCheck, startWatch, watchStatus } from '../services/postRelease';
import { setSyntheticProbe } from '../services/postReleaseSignals';

/** Post-release safety net (RT-1050 F, ADR 0138); merged into TOOLS in tools.ts. Every tool is owner/agent only. */

type Args = Record<string, unknown>;
interface PostReleaseTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

const ID = { type: 'string', description: 'The delivered request, e.g. "RT-0012".' };

function staff(ctx: Ctx): void {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
}

export const POST_RELEASE_TOOLS: PostReleaseTool[] = [
  {
    name: 'start_post_release_watch',
    description:
      'Open the post-release watch of a delivered request\'s deploy (RT-1050 F, ADR 0138): for window_minutes (default ' +
      `${DEFAULT_WINDOW_MINUTES}) the hub fetches the project's synthetic probes and asks Sentry for new issues and an error rate ` +
      'above the pre-release baseline. A regression files one urgent incident request and a rollback_plan; the hub never executes ' +
      'the rollback, the deploying session or the iMac does. The hub also starts watches by itself for fresh signed deploys. ' +
      'Idempotent per (request, deploy). Without signed deploy evidence pass deploy_ref (the deployed commit).',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: {
        id: ID,
        window_minutes: { type: 'integer', minimum: 5, maximum: 1440 },
        deploy_ref: { type: 'string', maxLength: 40, description: 'Commit sha of the deploy, only when no signed deploy evidence is linked.' },
      },
    },
    run: async (ctx, args) => {
      staff(ctx);
      return startWatch(ctx.env, {
        requestId: parseId(args.id),
        windowMinutes: typeof args.window_minutes === 'number' ? args.window_minutes : undefined,
        deployRef: typeof args.deploy_ref === 'string' ? args.deploy_ref : undefined,
      });
    },
  },
  {
    name: 'post_release_status',
    description:
      'Post-release watches of a request (id) or a project, newest first, with state (watching|healthy|regressed|rolled_back|expired), ' +
      'reason, last evidence, the incident request and the rollback_plan (who runs it, target commit, Cloudflare version / Fly release ' +
      'when the deploy evidence names them). Also the project\'s active synthetic probes. Owner/agent only; read-only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: ID, project: { type: 'string', description: 'Project id.' } } },
    run: (ctx, args) => {
      const hasId = args.id !== undefined && args.id !== '';
      return watchStatus(ctx, { requestId: hasId ? parseId(args.id) : undefined, project: typeof args.project === 'string' ? args.project.trim() : undefined });
    },
  },
  {
    name: 'run_post_release_check',
    description:
      'Run one check of the request\'s open watch now (probes + Sentry), whatever its schedule; it settles the watch when the ' +
      'verdict or the window says so. A watch that is no longer watching is returned unchanged (checked=false).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: ID } },
    run: (ctx, args) => runCheck(ctx, parseId(args.id)),
  },
  {
    name: 'confirm_rollback',
    description:
      'Record that the rollback_plan of a regressed watch was executed (by you, the deploying session, or the iMac): regressed -> ' +
      'rolled_back. The hub never rolls back by itself; this only records it.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: ID } },
    run: (ctx, args) => confirmRollback(ctx, parseId(args.id)),
  },
  {
    name: 'set_synthetic_probe',
    description:
      'Declare, replace or switch off (active=false) a synthetic probe (owner/agent only; denied to a cloud pass): an unauthenticated ' +
      'GET of a public https URL the hub fetches while a watch of the project is open; it fails when the status differs from ' +
      'expect_status (default 200) on every attempt, and a regression needs consecutive failed checks. Max 10 active per project.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project', 'url'],
      properties: {
        project: { type: 'string', description: 'Project id.' },
        url: { type: 'string', maxLength: 300, description: 'Public https URL, no credentials, no IP address.' },
        expect_status: { type: 'integer', minimum: 100, maximum: 599 },
        interval_minutes: { type: 'integer', minimum: 1, maximum: 60 },
        active: { type: 'boolean' },
      },
    },
    run: (ctx, args) => setSyntheticProbe(ctx, args),
  },
];
