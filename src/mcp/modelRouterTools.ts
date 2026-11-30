import { forbidden } from '../env';
import { isStaff, type Ctx } from '../services/context';
import { setModelRouter } from '../services/modelRouter';
import { modelRouterReport } from '../services/modelRouterRun';
import { setAiCostPolicy } from '../services/aiCostPolicy';

/** Model router (RT-1526, ADR 0164) and AI cost policy (RT-1532, ADR 0165); merged into TOOLS in tools.ts. */

type Args = Record<string, unknown>;

export const MODEL_ROUTER_TOOLS = [
  {
    name: 'get_model_router_report',
    description:
      'Model router (Haiku triage over a deterministic risk floor): mode (off | shadow | on) and expiry, requests compared so far out of 50, ' +
      'how its recommendations compare with the routes really used (same, cheaper, dearer, list-price ratio), the Haiku readings and their ' +
      'cost, and cost per COMPLETED task by task class (completed = first-time accepted: no failed review, no reopen, acceptance check not short). ' +
      'Owner and AI only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { days: { type: 'integer', description: 'Window in days, 1-90 (default 30).' } } },
    run: async (ctx: Ctx, args: Args) => {
      if (!isStaff(ctx)) throw forbidden();
      return modelRouterReport(ctx.env, { days: args.days });
    },
  },
  {
    name: 'set_model_router',
    description:
      'Switch the model router: "shadow" (default: compute and record, apply nothing), "on" (cloud routing and the iMac watcher use the ' +
      'recommendation inside the risk floor; refused until 50 requests are compared; expires after days, default 30, then shadow) or "off" ' +
      '(no Haiku readings). Without mode: the current status. Only the owner, or the iMac AI on the owner\'s word.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { mode: { type: 'string', enum: ['off', 'shadow', 'on'] }, days: { type: 'integer', description: 'Days until on/off expires (1-90).' } },
    },
    run: async (ctx: Ctx, args: Args) => setModelRouter(ctx, { mode: args.mode, days: args.days }),
  },
  {
    name: 'set_ai_cost_policy',
    description:
      'AI cost policy (RT-1532), setting ai_cost_policy. Levers: idle_check (code checks a wake still has work before a cloud session ' +
      'is started; on skips an empty wake), opus_cap (Opus on a floor that is neither locked nor risky runs Sonnet at high effort; ' +
      'locked/risky floors untouched), reopen_effort (one effort step more for task classes / request types often reopened). ' +
      'Modes: "shadow" (default: log what would change, change nothing), "on" (apply; expires after days, default 30, then shadow), ' +
      '"off". lever: one lever or "all" (default). Without mode: the status with the often-reopened classes. Only the owner, or ' +
      'the iMac AI on the owner\'s word.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['off', 'shadow', 'on'] },
        lever: { type: 'string', enum: ['all', 'idle_check', 'opus_cap', 'reopen_effort'] },
        days: { type: 'integer', description: 'Days until on/off expires (1-90).' },
        reopen_rate: { type: 'number', description: 'Reopen share from which a class counts as often reopened (0.01-1, default 0.25).' },
        min_samples: { type: 'integer', description: 'Deliveries a class needs before its rate counts (default 5).' },
      },
    },
    run: async (ctx: Ctx, args: Args) =>
      setAiCostPolicy(ctx, { mode: args.mode, lever: args.lever, days: args.days, reopen_rate: args.reopen_rate, min_samples: args.min_samples }),
  },
];
