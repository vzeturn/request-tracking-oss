import { invalid } from '../env';
import { parseRequestCode } from '../shared';
import type { Ctx } from '../services/context';
import { forbidden } from '../env';
import { isStaff } from '../services/context';
import { listAcceptanceBlockers } from '../services/acceptBlockers';
import { waiveAcceptance } from '../services/acceptWaiver';
import { recheckAcceptance } from '../services/acceptCheck';
import { anthropicOpsClient } from '../ai/opsAgent';

/** Owner waiver and blocker report (RT-1473, ADR 0156). Owner and agent only; merged into TOOLS in tools.ts. */

type Args = Record<string, unknown>;
interface WaiverTool { name: string; description: string; inputSchema: Record<string, unknown>; run: (ctx: Ctx, args: Args) => Promise<unknown> }

const ID = { type: 'string', description: 'Request code, e.g. "RT-0012".' };

export const WAIVER_TOOLS: WaiverTool[] = [
  {
    name: 'waive_acceptance_line',
    description:
      'Owner waiver of one acceptance line that has no evidence and will get none (RT-1473, ADR 0156): line = number of an unmet line of the ' +
      'current AI check (from 1), or partner_check=true for the on-site part. reason is required (10+ chars) and audited (event acceptance_waived, ' +
      'acceptance_waivers). Valid only on a ground of the project owner: you are the owner, ai_owner_mode_until is still running, or ' +
      'basis_comment_id is an owner comment on this request, after the delivery, that says it accepts. Never for law, money, customer data or ' +
      'owner_hold. confirm_delivery then counts the line as met and names it in the verification.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'reason'],
      properties: {
        id: ID, line: { type: 'integer', minimum: 1 }, partner_check: { type: 'boolean' },
        reason: { type: 'string', description: 'Why the line is accepted without evidence (at least 10 characters).' },
        basis_comment_id: { type: 'integer', description: 'Owner comment id that accepts, when owner mode is not running.' },
      },
    },
    run: async (ctx, args) => {
      const id = parseRequestCode(String(args.id ?? ''));
      if (id === null) throw invalid('id must be a request code such as RT-0012.');
      return waiveAcceptance(ctx, id, args);
    },
  },
  {
    name: 'rerun_accept_check',
    description:
      'Re-run the AI acceptance check of one delivered request now (RT-1494; same as POST /api/requests/:id/accept-check). Use it after adding evidence, or ' +
      'when the last check ended with no verdict. Needs status delivered (dry:true works on any status and only posts the table internally); force:true ' +
      'skips the "just checked" idle guard. Allowed for the owner, or for the agent while ai_owner_mode_until is running. Returns the run result.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id: ID, dry: { type: 'boolean' }, force: { type: 'boolean' } },
    },
    run: async (ctx, args) => {
      const id = parseRequestCode(String(args.id ?? ''));
      if (id === null) throw invalid('id must be a request code such as RT-0012.');
      return recheckAcceptance(ctx, id, { dry: args.dry, force: args.force }, anthropicOpsClient(ctx.env, { timeoutMs: 300_000, maxRetries: 1, gateway: true }));
    },
  },
  {
    name: 'list_acceptance_blockers',
    description:
      'Every delivered request with why it still waits (RT-1473): unmet AI lines (and whether an owner waiver may cover them), pending partner_check, ' +
      'missing/failed AI check, failing stored checks, owner hold. Read-only; project and limit (default 50) narrow it.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 } } },
    run: async (ctx, args) => {
      if (!isStaff(ctx)) throw forbidden();
      return listAcceptanceBlockers(ctx.env, { project: typeof args.project === 'string' && args.project ? args.project : undefined, limit: typeof args.limit === 'number' ? args.limit : undefined });
    },
  },
];
