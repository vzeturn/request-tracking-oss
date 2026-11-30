import { forbidden } from '../env';
import type { Ctx } from '../services/context';
import { runSimulation, setTargets, sloReport } from '../services/projectSlo';

/** Per-project SLO and weekly error budget (RT-1167, ADR 0143); merged into TOOLS in tools.ts. Owner/agent only. */

type Args = Record<string, unknown>;
const staff = (ctx: Ctx): void => { if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden(); };

export const SLO_TOOLS = [
  {
    name: 'get_project_slo',
    description:
      'SLO of every active project (or one with project): targets (availability, p95 latency, error rate), the 7-day measurements from synthetic ' +
      'probes and the log sweep, and the share of this UTC week\'s error budget spent. A project with state "exhausted" has its approved ' +
      'feature/change/ui/integration requests held back from dispatch; bugs, data, reports and questions still flow.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project: { type: 'string', description: 'Project id; omit for all.' } } },
    run: async (ctx: Ctx, args: Args) => { staff(ctx); return sloReport(ctx.env, Date.now(), typeof args.project === 'string' ? args.project : ''); },
  },
  {
    name: 'set_project_slo',
    description: 'Change a project\'s SLO targets (owner/agent only; denied to a cloud pass): availability 0.5-0.99999, p95_ms 50-60000, error_rate 0.00001-0.5. Omitted fields keep their value.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project'],
      properties: { project: { type: 'string' }, availability: { type: 'number' }, p95_ms: { type: 'integer' }, error_rate: { type: 'number' } },
    },
    run: async (ctx: Ctx, args: Args) => setTargets(ctx, args),
  },
  {
    name: 'simulate_slo_breach',
    description:
      'Acceptance drill: injects failed probes into the project\'s current week, reports that the budget reads as spent, that the hold would be ' +
      'placed and how many approved feature requests the dispatcher would keep back, then removes every trace. A real hold is never touched.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project'], properties: { project: { type: 'string' } } },
    run: async (ctx: Ctx, args: Args) => runSimulation(ctx, typeof args.project === 'string' ? args.project : '', Date.now()),
  },
];
