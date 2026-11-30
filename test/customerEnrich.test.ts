import { describe, expect, it } from 'vitest';
import { readEnriched, type Enricher } from '../src/ai/customerEnrich';
import { customerIdOf, enrichCustomer } from '../src/services/customerEnrich';
import { saveCustomer } from '../src/services/customers';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0321 S2: the hub looks a new customer up on the web and fills the profile with sources. */

const SITE = 'https://bluebayresort.com';
const fake = (calls: string[] = []): Enricher => async (input) => {
  calls.push(input.name);
  return {
    name: 'Blue Bay Resort', aliases: ['Blue Bay'], searches: 3,
    facts: [
      { field: 'kind', value: 'resort', source: SITE, confidence: 'high' },
      { field: 'rooms', value: 212, source: 'https://trip.com/x', confidence: 'high' },
      { field: 'province', value: 'Lâm Đồng', source: SITE, confidence: 'high' },
      { field: 'opened_year', value: 2008, source: 'https://blog.example', confidence: 'low' },
    ],
  };
};

describe('customer web lookup (RT-0321)', () => {
  it('keeps only valid facts from the model\'s JSON block', () => {
    const out = readEnriched('Đã tra.\n```json\n{"name":"Blue Bay Resort","aliases":["Blue Bay"],"facts":[' +
      '{"field":"rooms","value":212,"source":"https://a","confidence":"high"},' +
      '{"field":"rooms","value":999,"source":"https://b","confidence":"low"},' +
      '{"field":"tax_code","value":"34-00","source":"https://c","confidence":"low"},' +
      '{"field":"ceo_passport","value":"x","source":"https://d","confidence":"high"},' +
      '{"field":"website","value":"https://bluebayresort.com","source":"https://a","confidence":"high"}]}\n```', 2);
    expect(out.facts.map((f) => [f.field, f.value])).toEqual([['rooms', 212], ['website', 'https://bluebayresort.com']]);
    expect(out.searches).toBe(2);
    expect(() => readEnriched('no json here', 0)).toThrow(/no readable JSON/);
  });

  it('creates a draft with every fact sourced, in the AI\'s name', async () => {
    const env = testEnv();
    const result = await enrichCustomer(ctxOf(env, OWNER), { name: 'Blue Bay', website: SITE, org: 'acme' }, fake());
    expect(customerIdOf('Blue Bay Resort')).toBe('blue-bay-resort');
    expect(result.customer).toMatchObject({ id: 'blue-bay-resort', name: 'Blue Bay Resort', status: 'draft', aliases: ['Blue Bay'] });
    expect(result.customer.profile).toMatchObject({ kind: 'resort', rooms: 212, opened_year: 2008 });
    expect(result.customer.sources.opened_year).toMatchObject({ confidence: 'low', source: 'https://blog.example' });
    expect(result.customer.sources.rooms?.by).toMatch(/^AI tra cứu web/);
    expect(result).toMatchObject({ filled: ['kind', 'rooms', 'province', 'opened_year'], kept: [], searches: 3 });
  });

  it('never overwrites a confirmed or high fact, only fills gaps and low ones', async () => {
    const env = testEnv();
    await saveCustomer(ctxOf(env, OWNER), { id: 'blue-bay-resort', name: 'Blue Bay Resort', profile: { rooms: 200, opened_year: 2007 },
      sources: { rooms: { source: 'chủ dự án', confidence: 'confirmed' }, opened_year: { source: 'x', confidence: 'low' } } });
    const calls: string[] = [];
    const result = await enrichCustomer(ctxOf(env, OWNER), { id: 'blue-bay-resort' }, fake(calls));
    expect(calls).toEqual(['Blue Bay Resort']);
    expect(result.customer.profile).toMatchObject({ rooms: 200, opened_year: 2008, kind: 'resort' });
    expect(result.customer.status).toBe('confirmed');
    expect(result.kept).toEqual(['rooms']);
  });

  it('is for the owner and the AI only, and needs a name', async () => {
    const env = testEnv();
    await expect(enrichCustomer(ctxOf(env, PARTNER), { name: 'X Spa' }, fake())).rejects.toMatchObject({ status: 403 });
    await expect(enrichCustomer(ctxOf(env, AGENT), {}, fake())).rejects.toMatchObject({ code: 'INVALID' });
    await expect(enrichCustomer(ctxOf(env, AGENT), { id: 'nobody-here' }, fake())).rejects.toMatchObject({ status: 404 });
    await expect(enrichCustomer(ctxOf(env, AGENT), { name: 'X', website: 'javascript:1' }, fake())).rejects.toMatchObject({ code: 'INVALID' });
  });
});
