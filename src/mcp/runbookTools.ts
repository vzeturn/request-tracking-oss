import { forbidden } from '../env';
import type { Ctx } from '../services/context';
import { runbookReport } from '../services/runbooks';

/** Incident runbooks (RT-1174); merged into TOOLS in tools.ts. Owner/agent only. */
export const RUNBOOK_TOOLS = [
  {
    name: 'get_runbook_report',
    description:
      'Self-heal rate of the incident runbooks: for each of the 8 kinds (http_5xx, timeout, key_expired, sync_lag, db_slow, queue_backlog, cert_expiry, ' +
      'backup_stale) the runs, how many the hub healed by itself, how many failed (owner told) and the heal rate (healed / (healed + failed)).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { days: { type: 'integer', minimum: 1, maximum: 365, description: 'Window in days, default 30.' } } },
    run: async (ctx: Ctx, args: Record<string, unknown>) => {
      if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
      return runbookReport(ctx.env, Date.now(), typeof args.days === 'number' ? args.days : 30);
    },
  },
];
