import { complianceContext, findStandard, staleStandards, standardsDigest, topicsOf } from '../compliance/registry';
import { STANDARDS, TOPICS, type Topic } from '../compliance/standards';
import type { Ctx } from '../services/context';

/** MCP tool over the standards registry (ADR 0030); merged into TOOLS in tools.ts. Read-only, open to every caller. */

type Args = Record<string, unknown>;
interface StandardsTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

export async function getStandards(args: Args): Promise<unknown> {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (id) {
    const entry = findStandard(id);
    if (!entry) return { error: `Unknown standard id: ${id}`, ids: STANDARDS.map((s) => s.id) };
    const replacement = entry.replaced_by ? findStandard(entry.replaced_by) : undefined;
    return { ...entry, ...(replacement ? { use_instead: replacement } : {}) };
  }
  const text = typeof args.text === 'string' ? args.text : '';
  if (text) return { topics: topicsOf(text), digest: complianceContext(text) || 'No compliance topic detected in this text.' };
  const topic = typeof args.topic === 'string' && (TOPICS as readonly string[]).includes(args.topic) ? [args.topic as Topic] : undefined;
  return { digest: standardsDigest(topic), stale: staleStandards() };
}

export const STANDARDS_TOOLS: StandardsTool[] = [
  {
    name: 'get_standards',
    description:
      'The laws and standards the hub applies (Vietnamese law at its latest version, EU/US rules, OWASP, PCI DSS, WCAG, design and ' +
      'engineering standards). Call it before work that touches personal data, security, payments, invoices or tax, UI and images, ' +
      'AI features, e-commerce, accommodation declarations or mobile apps. With text (the request title + description) it returns the ' +
      'matching topics and their rules; with topic only that area; with id one entry (a superseded one names its replacement); with ' +
      'nothing the whole digest plus entries due for review. Superseded texts must never be cited as current.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        text: { type: 'string', description: 'Request text to match topics against.' },
        topic: { type: 'string', enum: [...TOPICS], description: 'One topic.' },
        id: { type: 'string', description: 'One entry id, e.g. vn-nd-356-2025.' },
      },
    },
    run: (_ctx, args) => getStandards(args),
  },
];
