import { invalid } from '../env';
import { parseRequestCode } from '../shared';
import type { Ctx } from '../services/context';
import { generateChecks, listChecks, runChecks } from '../services/acceptanceRunner';

/**
 * Acceptance checks (RT-1050 slice D, ADR 0136): the request's acceptance criteria as runnable checks. Owner and agent
 * (the iMac and a cloud pass alike) read, generate and run; a partner has no access. Merged into TOOLS in tools.ts.
 */

type Args = Record<string, unknown>;
interface AcceptanceTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

const idOf = (args: Args): number => {
  const id = parseRequestCode(String(args.id ?? ''));
  if (id === null) throw invalid('id must be a request code such as RT-0012.');
  return id;
};

const ID = { type: 'string', description: 'Request code, e.g. "RT-0012".' };

export const ACCEPTANCE_TOOLS: AcceptanceTool[] = [
  {
    name: 'generate_acceptance_checks',
    description:
      'Turn the request\'s acceptance criteria into stored, runnable checks (RT-1050 D, ADR 0136): http_probe ({method GET|HEAD, url, ' +
      'expect_status, expect_body_contains}, negation per clause: "không phải 404", "must not contain"), playwright (UI steps as data ' +
      'plus a Playwright script kept for regression) and dl_agent_aggregate. Only URLs and /paths on the project\'s own host are used ' +
      '(host of its admin console or of its http verifiers). Criteria that yield no check come back as `unchecked` with a reason; ' +
      'sentences left out of a partly checked criterion as `partial`. Idempotent: run again after the criteria change. The stored ' +
      'checks run at deliver; a failing one blocks the deliver (ACCEPTANCE_CHECKS_FAILED) unless it carries skip_acceptance_checks.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: ID } },
    run: async (ctx, args) => generateChecks(ctx, idOf(args)),
  },
  {
    name: 'list_acceptance_checks',
    description:
      'List stored acceptance checks: of one request (id: with their last status, mutation score and what its criteria still leave ' +
      'unchecked) or of a project (project: the active ones, regression=true for the regression suite only). Read-only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: ID, project: { type: 'string', description: 'Project id; instead of id.' },
        regression: { type: 'boolean', description: 'With project: only checks kept as regression (default false).' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
    run: async (ctx, args) => {
      const hasId = args.id !== undefined && args.id !== '';
      if (hasId === (typeof args.project === 'string' && args.project !== '')) throw invalid('Give exactly one of id or project.');
      return listChecks(ctx, {
        request: hasId ? idOf(args) : undefined, project: typeof args.project === 'string' ? args.project : undefined,
        regression: args.regression === true, limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
    },
  },
  {
    name: 'run_acceptance_checks',
    description:
      'Run the request\'s stored acceptance checks now and record the results. http_probe checks run here (GET/HEAD, 8 s timeout, ' +
      'redirects only within the project host); playwright checks run read-only in the Worker browser (writes aborted, no sign-in, ' +
      'project hosts only, at most 3 per run; target "demo" runs them on the project\'s registered demo), dl_agent_aggregate ' +
      'checks answer stored_not_run, never pass. Each ' +
      'probe that passed is scored by mutation: its inverted-condition mutants and a degraded (503, empty) response must make it ' +
      'fail; score = caught / total. Returns per-check results, the summary, the mutation score and the unchecked criteria.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id: ID, target: { type: 'string', enum: ['stored', 'demo'], description: 'Where playwright checks run (default stored).' } },
    },
    run: async (ctx, args) => runChecks(ctx, idOf(args), 'manual', args.target === 'demo' ? { target: 'demo' } : {}),
  },
];
