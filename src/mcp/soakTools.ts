import { invalid } from '../env';
import { parseRequestCode } from '../shared';
import type { Ctx } from '../services/context';
import { reportSoak } from '../services/soakCheck';

/** Soak after delivery (RT-1531, services/soakCheck.ts); merged into TOOLS in tools.ts. Owner/agent only. */

type Args = Record<string, unknown>;
interface SoakTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

export const SOAK_TOOLS: SoakTool[] = [
  {
    name: 'report_soak',
    description:
      'Result of the soak of a request delivered with soak_until (RT-1531). passed=true settles it; passed=false reopens the ' +
      'request to in_progress (no new approval) with detail as the reason, so the team fixes it. A soak with no result by ' +
      'soak_until plus the grace of setting soak_post_delivery is reopened by the hub itself. Refused when no soak is open.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'passed', 'detail'],
      properties: {
        id: { type: 'string', description: 'The delivered request, e.g. "RT-0012".' },
        passed: { type: 'boolean', description: 'Whether the soak passed (e.g. the release gate promoted the version).' },
        detail: { type: 'string', maxLength: 1000, description: 'What the soak showed, at least 10 characters (version, gate verdict, where checked).' },
      },
    },
    run: (ctx, args) => {
      const id = parseRequestCode(String(args.id ?? ''));
      if (!id) throw invalid('id must be a request code such as RT-0012.');
      if (typeof args.passed !== 'boolean') throw invalid('passed must be true or false.');
      return reportSoak(ctx, id, args.passed, String(args.detail ?? ''));
    },
  },
];
