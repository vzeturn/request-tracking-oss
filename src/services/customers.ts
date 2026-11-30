import { invalid, notFound, nowIso, forbidden } from '../env';
import { isStaff, scopedOrg, type Ctx } from './context';
import { TENANT_ID_RE } from './projectTenants';

/**
 * Customer registry (RT-0321, ADR 0055): every customer of every project is kept once here with a detailed business
 * profile, and each project's tenant links to it. Projects read the profile (get_customer) instead of keeping their
 * own copy. Each profile field carries where it came from and how sure that is, so AI-gathered facts stay marked until
 * someone confirms them. Business facts only: no identity numbers, no guest data; contacts are work contacts.
 */

export const CUSTOMER_ID_RE = /^[a-z0-9][a-z0-9-]{1,59}$/;
export const CONFIDENCE = ['confirmed', 'high', 'low'] as const;
export type Confidence = (typeof CONFIDENCE)[number];
export const STATUSES = ['draft', 'confirmed'] as const;
export type CustomerStatus = (typeof STATUSES)[number];

const TEXT = [
  'legal_name', 'brand', 'kind', 'tax_code', 'address', 'province', 'country', 'website', 'booking_url', 'timezone',
  'currency', 'group', 'summary', 'notes',
] as const;
const NUMBER = ['rooms', 'stars', 'opened_year'] as const;
const LIST = ['phones', 'emails', 'languages', 'social'] as const;
const CONTACT_KEYS = ['name', 'role', 'phone', 'email'] as const;
const PROPERTY_KEYS = ['name', 'kind', 'rooms', 'notes'] as const;
export const PROFILE_FIELDS = [...TEXT, ...NUMBER, ...LIST, 'contacts', 'properties'] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

export type Contact = Partial<Record<(typeof CONTACT_KEYS)[number], string>>;
export type Property = { name: string; kind?: string; rooms?: number; notes?: string };
export type Profile = Partial<Record<(typeof TEXT)[number], string> & Record<(typeof NUMBER)[number], number> &
  Record<(typeof LIST)[number], string[]> & { contacts: Contact[]; properties: Property[] }>;
export interface FieldSource { source: string; confidence: Confidence; by: string; at: string }
export interface CustomerLink { project_id: string; tenant_id: string; tenant_name: string }
export interface Customer {
  id: string;
  name: string;
  org: string;
  aliases: string[];
  status: CustomerStatus;
  profile: Profile;
  sources: Partial<Record<ProfileField, FieldSource>>;
  links: CustomerLink[];
  updated_at: string;
  updated_by: string;
}
export interface CustomerSummary { id: string; name: string; org: string; aliases: string[]; status: CustomerStatus; kind: string; province: string; links: CustomerLink[] }

type Row = { id: string; name: string; org: string; aliases: string; profile: string; sources: string; status: string; updated_at: string; updated_by: string };

const parse = <T>(raw: string, fallback: T): T => {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
};
/** Lower-case, accents removed: "Blue Bay" and "blue bay" find the same customer. */
export const fold = (text: string): string => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase();

const clip = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Checks one field of an incoming profile; null removes it. Unknown fields are refused so typos never vanish silently. */
function cleanField(field: string, value: unknown): unknown {
  if (value === null) return null;
  if ((TEXT as readonly string[]).includes(field)) {
    const text = clip(value, field === 'summary' || field === 'notes' ? 2000 : 300);
    if (!text) throw invalid(`${field}: cần chữ.`, { [field]: 'Cần chữ.' });
    return text;
  }
  if ((NUMBER as readonly string[]).includes(field)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100_000) throw invalid(`${field}: cần số.`, { [field]: 'Cần số.' });
    return value;
  }
  if ((LIST as readonly string[]).includes(field)) {
    if (!Array.isArray(value)) throw invalid(`${field}: cần danh sách.`, { [field]: 'Cần danh sách.' });
    return [...new Set(value.map((v) => clip(v, 200)).filter(Boolean))].slice(0, 20);
  }
  if (field === 'contacts' || field === 'properties') {
    if (!Array.isArray(value)) throw invalid(`${field}: cần danh sách.`, { [field]: 'Cần danh sách.' });
    const keys = field === 'contacts' ? CONTACT_KEYS : PROPERTY_KEYS;
    return value.filter(isRecord).slice(0, 50).map((item) => {
      const out: Record<string, unknown> = {};
      for (const key of keys) {
        if (key === 'rooms' && typeof item.rooms === 'number' && item.rooms >= 0) out.rooms = item.rooms;
        else if (key !== 'rooms' && clip(item[key], 300)) out[key] = clip(item[key], 300);
      }
      return out;
    }).filter((item) => Object.keys(item).length > 0);
  }
  throw invalid(`Trường không có trong hồ sơ khách hàng: ${field}.`, { [field]: `Dùng một trong: ${PROFILE_FIELDS.join(', ')}.` });
}

function sourceOf(ctx: Ctx, raw: unknown, at: string): FieldSource {
  const given = isRecord(raw) ? raw : {};
  const owner = ctx.actor.kind === 'owner';
  const confidence = (CONFIDENCE as readonly string[]).includes(given.confidence as string) ? (given.confidence as Confidence) : owner ? 'confirmed' : 'high';
  return { source: clip(given.source, 300) || (owner ? 'chủ dự án' : ctx.actor.name), confidence, by: ctx.actor.name, at };
}

async function linksOf(ctx: Ctx, ids: string[]): Promise<Map<string, CustomerLink[]>> {
  const map = new Map<string, CustomerLink[]>();
  if (ids.length === 0) return map;
  const { results } = await ctx.env.DB.prepare(
    `SELECT customer_id, project_id, tenant_id, tenant_name FROM customer_links WHERE customer_id IN (${ids.map(() => '?').join(',')}) ORDER BY project_id`,
  ).bind(...ids).all<CustomerLink & { customer_id: string }>();
  for (const { customer_id, ...link } of results) map.set(customer_id, [...(map.get(customer_id) ?? []), link]);
  return map;
}

function visible(ctx: Ctx): { sql: string; binds: string[] } {
  const org = scopedOrg(ctx);
  if (org === null) return { sql: '', binds: [] };
  // A person without an organisation sees nothing; '' is the owner-only bucket, never a match for them.
  return { sql: 'WHERE org = ? AND org <> \'\'', binds: [org] };
}

function toCustomer(row: Row, links: CustomerLink[]): Customer {
  return {
    id: row.id, name: row.name, org: row.org, aliases: parse<string[]>(row.aliases, []),
    status: (STATUSES as readonly string[]).includes(row.status) ? (row.status as CustomerStatus) : 'draft',
    profile: parse<Profile>(row.profile, {}), sources: parse(row.sources, {}), links, updated_at: row.updated_at, updated_by: row.updated_by,
  };
}

/** Customers the actor may see, optionally narrowed by a search over name, aliases, id, brand and legal name. */
export async function listCustomers(ctx: Ctx, query = '', projectId = ''): Promise<CustomerSummary[]> {
  const scope = visible(ctx);
  const { results } = await ctx.env.DB.prepare(`SELECT * FROM customers ${scope.sql} ORDER BY name`).bind(...scope.binds).all<Row>();
  const links = await linksOf(ctx, results.map((r) => r.id));
  const needle = fold(query.trim());
  return results.map((row) => toCustomer(row, links.get(row.id) ?? []))
    .filter((c) => !projectId || c.links.some((l) => l.project_id === projectId))
    .filter((c) => !needle || fold([c.id, c.name, ...c.aliases, c.profile.brand ?? '', c.profile.legal_name ?? '', ...c.links.map((l) => `${l.tenant_id} ${l.tenant_name}`)].join(' ')).includes(needle))
    .map((c) => ({ id: c.id, name: c.name, org: c.org, aliases: c.aliases, status: c.status, kind: c.profile.kind ?? '', province: c.profile.province ?? '', links: c.links }));
}

/** One customer by id, or by the tenant a project knows it as. */
export async function getCustomer(ctx: Ctx, ref: { id?: string; project_id?: string; tenant_id?: string }): Promise<Customer> {
  let id = (ref.id ?? '').trim();
  if (!id && ref.project_id && ref.tenant_id) {
    const link = await ctx.env.DB.prepare('SELECT customer_id FROM customer_links WHERE project_id = ? AND tenant_id = ?')
      .bind(ref.project_id, ref.tenant_id).first<{ customer_id: string }>();
    if (!link) throw notFound('Khách hàng này của dự án chưa được nối vào sổ khách hàng.');
    id = link.customer_id;
  }
  if (!id) throw invalid('Cần id, hoặc project_id kèm tenant_id.');
  const scope = visible(ctx);
  const row = await ctx.env.DB.prepare(`SELECT * FROM customers WHERE id = ? ${scope.sql ? "AND org = ? AND org <> ''" : ''}`)
    .bind(id, ...scope.binds).first<Row>();
  if (!row) throw notFound('Không tìm thấy khách hàng.');
  return toCustomer(row, (await linksOf(ctx, [id])).get(id) ?? []);
}

export interface CustomerInput {
  id?: unknown; name?: unknown; org?: unknown; aliases?: unknown; status?: unknown; profile?: unknown; sources?: unknown;
}

/** Creates a customer or merges into one: profile fields given replace the old value (null removes), others stay. */
export async function saveCustomer(ctx: Ctx, input: CustomerInput): Promise<Customer> {
  if (!isStaff(ctx) || ctx.actor.scope !== undefined) throw forbidden();
  const id = clip(input.id, 60).toLowerCase();
  if (!CUSTOMER_ID_RE.test(id)) throw invalid('Mã khách hàng: 2–60 ký tự a-z, 0-9, gạch nối (vd. blue-bay-resort).', { id: 'Mã không hợp lệ.' });
  const existing = await ctx.env.DB.prepare('SELECT * FROM customers WHERE id = ?').bind(id).first<Row>();
  const name = clip(input.name, 120) || existing?.name || '';
  if (name.length < 2) throw invalid('Tên khách hàng cần ít nhất 2 ký tự.', { name: 'Cần tên.' });
  const org = input.org === undefined ? existing?.org ?? '' : clip(input.org, 30).toLowerCase();
  if (org && !(await ctx.env.DB.prepare('SELECT id FROM orgs WHERE id = ?').bind(org).first())) throw invalid('Tổ chức không tồn tại.', { org: 'Xem list_orgs.' });
  const at = nowIso();
  const profile: Record<string, unknown> = existing ? parse(existing.profile, {}) : {};
  const sources: Record<string, unknown> = existing ? parse(existing.sources, {}) : {};
  const incoming = isRecord(input.profile) ? input.profile : {};
  const givenSources = isRecord(input.sources) ? input.sources : {};
  for (const [field, raw] of Object.entries(incoming)) {
    const value = cleanField(field, raw);
    if (value === null) { delete profile[field]; delete sources[field]; continue; }
    profile[field] = value;
    sources[field] = sourceOf(ctx, givenSources[field] ?? givenSources['*'], at);
  }
  const aliases = Array.isArray(input.aliases)
    ? [...new Set(input.aliases.map((a) => clip(a, 120)).filter(Boolean))].slice(0, 30)
    : parse<string[]>(existing?.aliases ?? '[]', []);
  const status = (STATUSES as readonly string[]).includes(input.status as string)
    ? (input.status as CustomerStatus) : (existing?.status as CustomerStatus | undefined) ?? (ctx.actor.kind === 'owner' ? 'confirmed' : 'draft');
  await ctx.env.DB.prepare(
    `INSERT INTO customers (id, name, org, aliases, profile, sources, status, created_at, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, org = excluded.org, aliases = excluded.aliases, profile = excluded.profile,
       sources = excluded.sources, status = excluded.status, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).bind(id, name, org, JSON.stringify(aliases), JSON.stringify(profile), JSON.stringify(sources), status, at, at, ctx.actor.name).run();
  return getCustomer(ctx, { id });
}

/** Ties a project's tenant to a customer (one customer per tenant), or unties it with remove. */
export async function linkCustomerTenant(
  ctx: Ctx, input: { customer_id?: unknown; project_id?: unknown; tenant_id?: unknown; tenant_name?: unknown; remove?: unknown },
): Promise<Customer> {
  if (!isStaff(ctx) || ctx.actor.scope !== undefined) throw forbidden();
  const customerId = clip(input.customer_id, 60);
  const projectId = clip(input.project_id, 60);
  const tenantId = clip(input.tenant_id, 100);
  if (!TENANT_ID_RE.test(tenantId)) throw invalid('Mã tenant không hợp lệ.', { tenant_id: 'Mã tenant của dự án.' });
  if (!(await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first())) throw invalid('Dự án không tồn tại.', { project_id: 'Xem list_projects.' });
  if (!(await ctx.env.DB.prepare('SELECT id FROM customers WHERE id = ?').bind(customerId).first())) throw notFound('Không tìm thấy khách hàng.');
  if (input.remove === true) {
    await ctx.env.DB.prepare('DELETE FROM customer_links WHERE project_id = ? AND tenant_id = ? AND customer_id = ?').bind(projectId, tenantId, customerId).run();
  } else {
    await ctx.env.DB.prepare(
      `INSERT INTO customer_links (project_id, tenant_id, customer_id, tenant_name, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id, tenant_id) DO UPDATE SET customer_id = excluded.customer_id, tenant_name = excluded.tenant_name`,
    ).bind(projectId, tenantId, customerId, clip(input.tenant_name, 120) || tenantId, nowIso()).run();
  }
  return getCustomer(ctx, { id: customerId });
}
