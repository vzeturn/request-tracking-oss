import { AppError, forbidden, invalid } from '../env';
import { anthropicEnricher, enrichModel, type Enricher } from '../ai/customerEnrich';
import { dailyBudget, recordUsage } from './aiusage';
import { isStaff, type Ctx } from './context';
import { CUSTOMER_ID_RE, fold, getCustomer, saveCustomer, type Customer, type ProfileField } from './customers';

/**
 * "Look it up for me" (RT-0321): the hub searches the web for a customer and fills the registry profile, every fact
 * with the page it came from. It only fills what is missing or still marked low; a fact someone confirmed, or one
 * already read from an official source, is never overwritten. A new customer starts as a draft for the owner to confirm.
 */

export interface EnrichRequest { id?: unknown; name?: unknown; website?: unknown; hint?: unknown; org?: unknown }
export interface EnrichResult { customer: Customer; filled: string[]; kept: string[]; searches: number }

const clip = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** A registry key from a display name: "Blue Bay Resort" → "blue-bay-resort". */
export function customerIdOf(name: string): string {
  return fold(name).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

async function existingCustomer(ctx: Ctx, id: string): Promise<Customer | null> {
  try {
    return await getCustomer(ctx, { id });
  } catch (error) {
    if (error instanceof AppError && error.status === 404) return null;
    throw error;
  }
}

export async function enrichCustomer(ctx: Ctx, input: EnrichRequest, given?: Enricher): Promise<EnrichResult> {
  if (!isStaff(ctx) || ctx.actor.scope !== undefined) throw forbidden();
  const askedName = clip(input.name, 120);
  const askedId = clip(input.id, 60).toLowerCase();
  if (!askedName && !askedId) throw invalid('Cần tên khách hàng.', { name: 'Cần tên.' });
  const website = clip(input.website, 300);
  if (website && !/^https?:\/\/[^\s]+$/i.test(website)) throw invalid('Website cần bắt đầu bằng http(s)://.', { website: 'Địa chỉ không hợp lệ.' });

  let existing = askedId ? await existingCustomer(ctx, askedId) : null;
  if (askedId && !existing) throw new AppError(404, 'NOT_FOUND', 'Không có khách hàng này.');
  if (!existing && askedName) existing = await existingCustomer(ctx, customerIdOf(askedName));

  const budget = await dailyBudget(ctx.env, 'customer', Date.now());
  if (!budget.ok) throw new AppError(503, 'AI_BUDGET', 'Trợ lý AI đã dùng hết hạn mức. Bạn vẫn nhập tay hồ sơ khách hàng được.');
  const enricher = given ?? anthropicEnricher(ctx.env, (usage) => void recordUsage(ctx.env, 'customer', usage));
  if (!enricher) throw new AppError(503, 'AI_OFF', 'Hub chưa bật trợ lý AI.');

  const found = await enricher({
    name: existing?.name ?? askedName,
    website: website || existing?.profile.website,
    hint: clip(input.hint, 500) || existing?.aliases.join(', '),
  });

  const profile: Record<string, unknown> = {};
  const sources: Record<string, { source: string; confidence: string }> = {};
  const filled: string[] = [];
  const kept: string[] = [];
  for (const fact of found.facts) {
    const field = fact.field as ProfileField;
    const had = existing?.sources[field];
    const hasValue = existing?.profile[field] !== undefined;
    if (hasValue && had && had.confidence !== 'low') { kept.push(fact.field); continue; }
    profile[fact.field] = fact.value;
    sources[fact.field] = { source: fact.source, confidence: fact.confidence };
    filled.push(fact.field);
  }

  const id = existing?.id ?? (askedId || customerIdOf(found.name || askedName));
  if (!CUSTOMER_ID_RE.test(id)) throw invalid('Không tạo được mã khách hàng từ tên này; hãy đặt tên bằng chữ.', { name: 'Tên không hợp lệ.' });
  const name = existing?.name ?? found.name ?? askedName;
  const aliases = [...new Set([...(existing?.aliases ?? []), ...found.aliases, askedName].filter((a) => a && a !== name))];
  // Facts are written in the AI's name, so the profile shows who gathered them; the owner's later edits read as confirmed.
  const asAi: Ctx = { ...ctx, actor: { ...ctx.actor, kind: 'agent', name: `AI tra cứu web (${enrichModel(ctx.env)})` } };
  const customer = await saveCustomer(asAi, {
    id, name, aliases, profile, sources,
    ...(existing ? {} : { status: 'draft', org: clip(input.org, 30).toLowerCase() }),
  });
  return { customer, filled, kept, searches: found.searches };
}
