import type { PartnerTool } from './partnerTools';
import { docReadCostByProject, logDocReadCost } from '../services/docReadCost';
import { listDocReadKeys, mintDocReadKey, revokeDocReadKey } from '../services/docReadKeys';

const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', minimum: 1, description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

/** Owner / iMac tools over document-reading keys (RT-1684); minting and revoking are the owner's or the iMac's only. */
export const DOC_READ_KEY_TOOLS: PartnerTool[] = [
  {
    name: 'doc_read_key_create',
    description: 'Mint a key for a project to call POST /api/ai/document-read (RT-1684): Authorization "Bearer <key>", body {image_base64, media_type, expected, hotel}. ' +
      'Returned ONCE; store it in the project\'s secrets, never in a comment or log. Defaults: 500 calls/day per key, 150/day per hotel.',
    inputSchema: obj({
      project_id: str('Existing project id.'), label: str('2-60 characters: who holds the key.'),
      expires_days: int('Optional expiry in days.'), per_day: int('Calls per day for the key.'), per_hotel_day: int('Calls per day per hotel.'),
    }, ['project_id', 'label']),
    run: (ctx, args) => mintDocReadKey(ctx, args),
  },
  {
    name: 'doc_read_key_list',
    description: 'Document-reading keys (no secrets): project, label, limits, expiry, revoked_at, last_used_at, calls_total, calls_today, cost_usd_month.',
    inputSchema: obj({ project_id: str('Only this project.') }),
    run: (ctx, args) => listDocReadKeys(ctx, typeof args.project_id === 'string' ? args.project_id : undefined),
  },
  {
    name: 'doc_read_key_revoke',
    description: 'Revoke a document-reading key at once (later calls get 401).',
    inputSchema: obj({ key_id: str('The 8-character key id.') }, ['key_id']),
    run: (ctx, args) => revokeDocReadKey(ctx, args.key_id),
  },
  {
    name: 'doc_read_cost',
    description: 'Document-reading cost for a month (RT-1690), grouped by project and hotel: calls, ok/low_confidence/unreadable/error counts, fresh/output tokens, cost_usd. ' +
      'With log=true and a project_id, also writes that project\'s month as one "ai" cost line (idempotent, USD converted at setting cost_usd_vnd, default 25500). Owner or iMac only.',
    inputSchema: obj({
      month: str('YYYY-MM.'), project_id: str('Only this project (required with log).'), log: { type: 'boolean', description: 'Also write the cost line.' },
    }, ['month']),
    run: async (ctx, args) => {
      const report = await docReadCostByProject(ctx, args);
      return args.log === true ? { ...report, logged: await logDocReadCost(ctx, args) } : report;
    },
  },
];
