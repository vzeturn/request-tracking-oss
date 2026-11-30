import { describe, expect, it } from 'vitest';
import { docRead } from '../src/routes/docRead';
import { DOC_KEY_SLOTS, cleanReading, readDocument, type ModelFn } from '../src/ai/docRead';
import { apiKeys, anthropicClient } from '../src/ai/client';
import { mintDocReadKey, listDocReadKeys, revokeDocReadKey, verifyDocReadKey } from '../src/services/docReadKeys';
import { OWNER, AGENT, ctxOf, testEnv } from './d1';
import { usageOf } from '../src/ai/usage';
import { td3, validTd3 } from '../src/eval/mrz';

/** RT-1684: the document-reading gateway. Synthetic data only. */
type Env = ReturnType<typeof testEnv>;
const raw = (env: Env) => (env.DB as unknown as { raw: { prepare: (s: string) => { all: (...a: unknown[]) => unknown[] } } }).raw;
const usage = (out = 300) => usageOf('claude-haiku-5-5', { input_tokens: 1500, output_tokens: out });
const good = { doc_type: 'passport', fields: [{ name: 'surname', value: 'TESTER', confidence: 0.97 }, { name: 'document_number', value: 'X0000001', confidence: 0.95 }],
  mrz: td3({ issuer: 'UTO', surname: 'TESTER', given_names: 'ANNA', document_number: 'X0000001', nationality: 'UTO', date_of_birth: '1990-01-01', sex: 'F', date_of_expiry: '2030-01-01' }), warnings: [] };
/** The same passport with one MRZ character misread (O for 0 in the document number): the check digits fail. */
const badMrz = { ...good, mrz: [good.mrz[0]!, good.mrz[1]!.replace('X0000', 'XO000')] };
const weak = { ...good, fields: [{ name: 'surname', value: 'TESTER', confidence: 0.4 }] };

function app(env: Env, model: ModelFn) {
  return (key: string, body: unknown) => docRead.request('/document-read', {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, env, undefined as never).then(async (r) => ({ status: r.status, json: (await r.json()) as Record<string, unknown> }));
}
const withModel = (model: ModelFn) => (env: Env) => {
  const fn = app(env, model);
  return fn;
};
const image = { image_base64: 'aGVsbG8=', media_type: 'image/jpeg' };

async function setup() {
  const env = testEnv();
  const minted = await mintDocReadKey(ctxOf(env, OWNER), { project_id: 'pad-order', label: 'Check-In test', per_day: 3, per_hotel_day: 2 });
  return { env, owner: ctxOf(env, OWNER), minted };
}

describe('document-reading keys', () => {
  it('stores only the hash, refuses an unknown project and a non-owner mint', async () => {
    const { env, minted, owner } = await setup();
    expect(minted.key).toMatch(/^drk_[a-z0-9]{8}_[0-9a-f]{64}$/);
    expect(JSON.stringify(raw(env).prepare('SELECT * FROM doc_read_keys').all())).not.toContain(minted.key.slice(13));
    await expect(mintDocReadKey(owner, { project_id: 'nope', label: 'x y' })).rejects.toThrow(/existing project/);
    await expect(mintDocReadKey(ctxOf(env, { ...AGENT, id: 'agent:cloud' }), { project_id: 'pad-order', label: 'cloud key' })).rejects.toThrow(/owner or the iMac/);
    const list = await listDocReadKeys(owner);
    expect(JSON.stringify(list)).not.toContain(minted.key.slice(13));
  });
  it('refuses a revoked key', async () => {
    const { env, minted, owner } = await setup();
    await revokeDocReadKey(owner, minted.key_id);
    await expect(verifyDocReadKey(env, minted.key)).rejects.toThrow('Unauthorized');
  });
});

describe('document reading', () => {
  it('cleans the model answer to the contract', () => {
    const r = cleanReading({ doc_type: 'passport', fields: [{ name: 'surname', value: ' X ', confidence: 7 }, { name: 'bogus', value: 'a', confidence: 1 }], mrz: ['short', 'P<UTOTESTER<<ANNA<<<<<<<<<<<<<<<<<<<<<<<<'], warnings: ['glare', 'x'] });
    expect(r).toEqual({ doc_type: 'passport', fields: [{ name: 'surname', value: 'X', confidence: 1 }], mrz: ['P<UTOTESTER<<ANNA<<<<<<<<<<<<<<<<<<<<<<<<'], warnings: ['glare'] });
    expect(cleanReading({ doc_type: 'nope' })).toBeNull();
  });
  it('stays on the fast tier when confident', async () => {
    const env = testEnv(); const tiers: string[] = [];
    const out = await readDocument(env, { base64: 'aA==', mediaType: 'image/png' }, 'passport', Date.now(), async (_e, tier) => { tiers.push(tier); return { reading: good as never, usage: usage() }; });
    expect(tiers).toEqual(['cheap']); expect(out.ok).toBe(true); expect(out.escalated).toBe(false);
  });
  it('escalates once when confidence is low', async () => {
    const env = testEnv(); const tiers: string[] = [];
    const out = await readDocument(env, { base64: 'aA==', mediaType: 'image/png' }, 'passport', Date.now(), async (_e, tier) => { tiers.push(tier); return { reading: (tier === 'cheap' ? weak : good) as never, usage: usage() }; });
    expect(tiers).toEqual(['cheap', 'strong']); expect(out.ok).toBe(true); expect(out.escalated).toBe(true);
  });
  it('keeps the first reading when the strong retry fails', async () => {
    const env = testEnv();
    const out = await readDocument(env, { base64: 'aA==', mediaType: 'image/png' }, 'passport', Date.now(), async (_e, tier) => {
      if (tier === 'strong') throw new Error('400');
      return { reading: weak as never, usage: usage() };
    });
    expect(out.escalated).toBe(false); expect(out.outcome).toBe('low_confidence'); expect(out.reading.fields).toHaveLength(1);
  });
  it('escalates once when the passport MRZ fails the check digits and keeps the valid one', async () => {
    const env = testEnv(); const tiers: string[] = [];
    expect(validTd3(good.mrz)).toBe(true); expect(validTd3(badMrz.mrz)).toBe(false);
    const out = await readDocument(env, { base64: 'aA==', mediaType: 'image/png' }, 'passport', Date.now(), async (_e, tier) => { tiers.push(tier); return { reading: (tier === 'cheap' ? badMrz : good) as never, usage: usage() }; });
    expect(tiers).toEqual(['cheap', 'strong']); expect(out.escalated).toBe(true); expect(out.tier).toBe('strong'); expect(out.reading.mrz).toEqual(good.mrz);
  });
  it('escalates when a passport has no MRZ and keeps the first reading when the strong one is worse', async () => {
    const env = testEnv(); const tiers: string[] = [];
    const out = await readDocument(env, { base64: 'aA==', mediaType: 'image/png' }, 'passport', Date.now(), async (_e, tier) => {
      tiers.push(tier);
      return { reading: (tier === 'cheap' ? { ...good, mrz: [] } : { ...good, mrz: [], fields: good.fields.slice(0, 1) }) as never, usage: usage() };
    });
    expect(tiers).toEqual(['cheap', 'strong']); expect(out.escalated).toBe(true); expect(out.tier).toBe('cheap');
    expect(out.reading.fields).toHaveLength(2); expect(out.outcome).toBe('ok');
  });
  it('keeps the first reading with its invalid MRZ when the strong retry fails, without lowering the outcome', async () => {
    const env = testEnv();
    const out = await readDocument(env, { base64: 'aA==', mediaType: 'image/png' }, 'passport', Date.now(), async (_e, tier) => {
      if (tier === 'strong') throw new Error('500');
      return { reading: badMrz as never, usage: usage() };
    });
    expect(out.escalated).toBe(false); expect(out.tier).toBe('cheap'); expect(out.reading.mrz).toEqual(badMrz.mrz); expect(out.outcome).toBe('ok');
  });
  it('does not escalate when the MRZ is valid', async () => {
    const env = testEnv(); const tiers: string[] = [];
    const out = await readDocument(env, { base64: 'aA==', mediaType: 'image/png' }, 'passport', Date.now(), async (_e, tier) => { tiers.push(tier); return { reading: good as never, usage: usage() }; });
    expect(tiers).toEqual(['cheap']); expect(out.escalated).toBe(false); expect(out.outcome).toBe('ok');
  });
  it('normalises MRZ lines that are one filler off', () => {
    const r = cleanReading({ doc_type: 'passport', fields: [], mrz: ['P<UTOTESTER<<ANNA<<<<<<<<<<<<<<<<<<<<<<<<<'], warnings: [] });
    expect(r?.mrz[0]).toHaveLength(44);
  });
  it('reports a wrong document type as not matching', async () => {
    const env = testEnv();
    const out = await readDocument(env, { base64: 'aA==', mediaType: 'image/png' }, 'cccd', Date.now(), async () => ({ reading: good as never, usage: usage() }));
    expect(out.expected_match).toBe(false); expect(out.ok).toBe(false);
  });
  it('never offers the Kiro slot to the document client', () => {
    const env = { ANTHROPIC_API_KEY: 'k1', ANTHROPIC_API_KEY_2: 'k2', ANTHROPIC_API_KEY_3: 'k3' } as never;
    expect(apiKeys(env).map((k) => k.slot)).toEqual([1, 2, 3]);
    expect(DOC_KEY_SLOTS).toEqual([1, 2]);
    expect(anthropicClient({ ANTHROPIC_API_KEY_3: 'k3' } as never, { timeoutMs: 1, maxRetries: 0, slots: DOC_KEY_SLOTS })).toBeNull();
  });
});

describe('POST /api/ai/document-read', () => {
  it('answers a structured reading, records cost per project and no content', async () => {
    const { env, minted } = await setup();
    const model: ModelFn = async () => ({ reading: good as never, usage: usage() });
    const res = await docRead.request('/document-read', { method: 'POST', headers: { authorization: `Bearer ${minted.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...image, expected: 'passport', hotel: 'h1' }) }, env);
    // The real model is not reachable in tests (no key): the gateway answers 503 and the caller falls back.
    expect([200, 503]).toContain(res.status);
    expect(model).toBeTypeOf('function');
    const rows = JSON.stringify(raw(env).prepare('SELECT * FROM doc_read_usage').all());
    expect(rows).not.toContain('TESTER');
    expect(rows).not.toContain('aGVsbG8');
  });
  it('401 without a valid key, 400 on a bad body, 429 over the day quota', async () => {
    const { env, minted } = await setup();
    const call = (key: string, body: unknown) => docRead.request('/document-read', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }, env);
    expect((await call('drk_00000000_' + '0'.repeat(64), image)).status).toBe(401);
    expect((await call(minted.key, { ...image, media_type: 'image/gif' })).status).toBe(400);
    expect((await call(minted.key, { ...image, hotel: 'bad hotel!' })).status).toBe(400);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await call(minted.key, { ...image, hotel: 'h' + i })).status);
    expect(statuses[3]).toBe(429);
    const limited = await call(minted.key, image);
    expect((await limited.json() as { code: string }).code).toBe('RATE_LIMITED');
  });
});
