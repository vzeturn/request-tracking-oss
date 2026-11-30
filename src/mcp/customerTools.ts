import type { Ctx } from '../services/context';
import { CONFIDENCE, PROFILE_FIELDS, STATUSES, getCustomer, linkCustomerTenant, listCustomers, saveCustomer } from '../services/customers';

/** MCP tools over the customer registry (RT-0321, ADR 0055); merged into TOOLS in tools.ts. */

type Args = Record<string, unknown>;
interface CustomerTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

const str = (description: string) => ({ type: 'string', description });
const text = (args: Args, key: string): string => (typeof args[key] === 'string' ? (args[key] as string) : '');

export const CUSTOMER_TOOLS: CustomerTool[] = [
  {
    name: 'list_customers',
    description:
      'The customer registry: every customer of every project, kept once (e.g. "Blue Bay Resort" for all its tenants). ' +
      'Search by any name, alias or tenant id, accents optional ("blue bay" finds "Blue Bay"); project_id narrows to customers ' +
      'linked to that project. Use it before creating a tenant or naming a customer anywhere, so every project uses the same customer.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { query: str('Words to search.'), project_id: str('Only customers linked to this project.') } },
    run: (ctx, args) => listCustomers(ctx, text(args, 'query'), text(args, 'project_id')),
  },
  {
    name: 'get_customer',
    description:
      'Full profile of one customer: legal name, brand, tax code, address, phones, e-mails, website, work contacts, ' +
      'properties/outlets, rooms, stars and notes, with the source and confidence of each field, and every project tenant ' +
      'linked to it. Pass id, or project_id + tenant_id to find the customer behind a tenant. Projects read customer facts ' +
      'here instead of keeping their own copy; facts marked confidence "low" are unconfirmed.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: str('Customer id, e.g. "blue-bay-resort".'), project_id: str('Project id.'), tenant_id: str('Tenant id in that project.') },
    },
    run: (ctx, args) => getCustomer(ctx, { id: text(args, 'id'), project_id: text(args, 'project_id'), tenant_id: text(args, 'tenant_id') }),
  },
  {
    name: 'save_customer',
    description:
      'Create a customer or merge facts into one (owner and AI only). profile fields given replace the stored value, null ' +
      'removes one, fields not given stay. Give each fact a source (web address, document, project, "chủ dự án") and a ' +
      'confidence: "confirmed" (owner or an official record), "high" (the customer\'s own site or a project\'s data), "low" ' +
      '(guessed or one weak source). When creating a new customer, look it up first (official site, booking pages, maps, ' +
      'business register) and fill every field you can find with its source; status "draft" until the owner confirms. ' +
      'Business facts only: no identity numbers, no guest data, no secrets; contacts are work contacts.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: {
        id: str('Stable key, a-z 0-9 dashes, from the canonical name (e.g. "blue-bay-resort").'),
        name: str('Canonical display name used by every project.'),
        org: str('Organisation whose people may see it (list_orgs), e.g. "acme"; "" = owner only.'),
        aliases: { type: 'array', items: { type: 'string' }, description: 'Other names people use ("Blue Bay", "BLUE BAY BAY"). Replaces the list.' },
        status: { type: 'string', enum: [...STATUSES] },
        profile: {
          type: 'object', additionalProperties: false,
          description: 'Fields: text (legal_name, brand, kind e.g. resort/hotel/spa/restaurant, tax_code, address, province, country, website, booking_url, timezone, currency, group, summary, notes); numbers (rooms, stars, opened_year); lists of text (phones, emails, languages, social); contacts [{name, role, phone, email}]; properties [{name, kind, rooms, notes}] for outlets such as a spa or restaurant.',
          properties: Object.fromEntries(PROFILE_FIELDS.map((f) => [f, {}])),
        },
        sources: {
          type: 'object',
          description: 'Per profile field (or "*" for all given fields): {source, confidence}.',
          additionalProperties: { type: 'object', properties: { source: { type: 'string' }, confidence: { type: 'string', enum: [...CONFIDENCE] } } },
        },
      },
    },
    run: (ctx, args) => saveCustomer(ctx, args),
  },
  {
    name: 'link_customer_tenant',
    description:
      'Tie a project\'s tenant to a registry customer (owner and AI only), so that project follows the shared profile; ' +
      'remove: true unties it. One customer per tenant; a customer can have tenants in many projects.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['customer_id', 'project_id', 'tenant_id'],
      properties: {
        customer_id: str('Customer id.'), project_id: str('Project id.'), tenant_id: str('The tenant\'s id or slug in that project.'),
        tenant_name: str('How the project names it today.'), remove: { type: 'boolean' },
      },
    },
    run: (ctx, args) => linkCustomerTenant(ctx, args),
  },
];
