import type { Ctx } from '../services/context';
import { rankCompare } from '../services/compareRun';

/** Compare mode (RT-1538, Orca F4, ADR 0166); merged into TOOLS in tools.ts. */

type Args = Record<string, unknown>;

export const COMPARE_TOOLS = [
  {
    name: 'report_compare',
    description:
      'Compare mode (Orca F4, setting orca_f4_enabled): report the variants of a finished compare run and get the winner by the rubric ' +
      '(tests green, then smallest diff, then lowest cost; a failed or timed-out variant ranks last and never blocks), the comparison ' +
      'table for the request and the model-value ledger row. With baseline (the variant the current routing would have used) ' +
      "the answer and the row say whether the compare won (win: yes = green and cheaper than it, ADR 0166). " +
      'Writes nothing on the hub. iMac watcher (agent/compare.py) and owner only.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'results'],
      properties: {
        id: { type: 'integer', description: 'Request id.' },
        baseline: { type: 'string', description: 'model/effort the current routing (model router or watcher tier) would have run, e.g. opus/medium.' },
        results: {
          type: 'array', minItems: 1, maxItems: 3,
          items: {
            type: 'object', additionalProperties: false, required: ['variant', 'tests_green', 'diff_lines', 'cost_usd', 'seconds'],
            properties: {
              variant: { type: 'string', description: 'model/effort, e.g. sonnet/medium.' },
              tests_green: { type: 'boolean' },
              diff_lines: { type: 'integer', description: 'Lines added + removed against the base.' },
              cost_usd: { type: 'number' },
              seconds: { type: 'number', description: 'Wall time from start to the result.' },
              failed: { type: 'string', description: 'Why the variant gave no usable result (timeout, worktree failed, ...).' },
            },
          },
        },
      },
    },
    run: async (ctx: Ctx, args: Args) => rankCompare(ctx, { id: Number(args.id), results: args.results, baseline: args.baseline }),
  },
];
