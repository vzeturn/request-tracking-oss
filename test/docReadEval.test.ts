import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readDocument, type DocReading, type ModelFn } from '../src/ai/docRead';
import { usageOf } from '../src/ai/usage';
import { DOC_EVAL_FILE, normalise, runDocReadEval, scoreCase, summariseDocRead, type DocEvalCase, type DocEvalFile, type DocEvalSample } from '../src/eval/docReadEval';
import { checkDigit, td3, validTd3 } from '../src/eval/mrz';
import { testEnv } from './d1';

/** RT-1684 slice 2: the document-reader golden set and its scorer. Fake models only; the live API is never called here. */
const file: DocEvalFile = DOC_EVAL_FILE.parse(JSON.parse(readFileSync(new URL('../eval/doc-read/cases.json', import.meta.url), 'utf8')));
const samples = new Map(file.samples.map((s) => [s.id, s]));
const usage = () => usageOf('claude-haiku-5-5', { input_tokens: 1600, output_tokens: 250 });

/** What a perfect reader reports for a sample, with the case's warning on a degraded image. */
const perfect = (c: DocEvalCase, s: DocEvalSample): DocReading => ({
  doc_type: s.doc_type,
  fields: Object.entries(s.fields).map(([name, value]) => ({ name, value, confidence: 0.97 })),
  mrz: s.mrz ?? [],
  warnings: c.variant === 'clean' ? [] : [c.warnings_any![0]!],
});

/** Reads every case through the real readDocument with `answer` as the model; the image carries the case id. */
function reader(answer: (c: DocEvalCase, s: DocEvalSample) => DocReading) {
  const env = testEnv();
  const model: ModelFn = async (_env, _tier, image) => {
    const c = file.cases.find((x) => x.id === atob(image.base64))!;
    return { reading: answer(c, samples.get(c.sample)!), usage: usage() };
  };
  return (c: DocEvalCase) => readDocument(env, { base64: btoa(c.id), mediaType: 'image/jpeg' }, c.expected, Date.now(), model);
}

describe('document-reader golden set file', () => {
  it('is synthetic and covers every document type, a blurred, a glare and a wrong-type case', () => {
    expect(new Set(file.samples.map((s) => s.doc_type))).toEqual(new Set(['passport', 'evisa_vn', 'cccd']));
    expect(new Set(file.cases.map((c) => c.variant))).toEqual(new Set(['clean', 'blur', 'glare']));
    expect(file.cases.some((c) => c.expected !== 'any' && c.expected !== samples.get(c.sample)!.doc_type)).toBe(true);
    for (const s of file.samples.filter((x) => x.doc_type === 'passport')) expect(s.fields.nationality).toBe('UTO');
    for (const s of file.samples.filter((x) => x.doc_type === 'cccd')) expect(s.fields.document_number).toMatch(/^0{6}\d{6}$/);
  });
  it('carries passport MRZs with valid check digits that match the printed fields', () => {
    for (const s of file.samples.filter((x) => x.doc_type === 'passport')) {
      expect(validTd3(s.mrz!)).toBe(true);
      expect(s.mrz).toEqual(td3({ issuer: 'UTO', ...(s.fields as never) }));
    }
  });
  it('computes ICAO check digits (ICAO 9303 specimen) and refuses a wrong one', () => {
    const specimen = ['P<UTOERIKSSON<<ANNA<MARIA'.padEnd(44, '<'), 'L898902C36UTO7408122F1204159ZE184226B<<<<<10'];
    expect(checkDigit('L898902C3')).toBe('6');
    expect(validTd3(specimen)).toBe(true);
    expect(validTd3([specimen[0]!, specimen[1]!.replace('C36', 'C37')])).toBe(false);
  });
});

describe('document-reader scorer', () => {
  it('normalises dates, sex, nationality and numbers', () => {
    expect(normalise('date_of_birth', '01/02/1995')).toBe('1995-02-01');
    expect(normalise('sex', 'Nữ / F')).toBe('F');
    expect(normalise('nationality', 'Việt Nam')).toBe('VNM');
    expect(normalise('document_number', 'UT 000 0001')).toBe('UT0000001');
    expect(normalise('full_name', ' trần  thị thử ')).toBe('TRẦN THỊ THỬ');
  });
  it('scores an MRZ with a miscounted filler run as right, a missing line or a wrong digit as wrong', () => {
    const c = file.cases[0]!;
    const s = samples.get(c.sample)!;
    const outcome = (mrz: string[]) => ({ ok: true, reading: { ...perfect(c, s), mrz }, expected_match: true, model: 'm', tier: 'cheap' as const, escalated: false, outcome: 'ok', tokens: { fresh: 0, output: 0 }, costUsd: 0 });
    const mrzOf = (mrz: string[]) => scoreCase(c, s, outcome(mrz)).fields.find((f) => f.name === 'mrz')!.status;
    expect(mrzOf([s.mrz![0]!.slice(0, 40), s.mrz![1]!.replace('<<<<', '<<<<<')])).toBe('correct');
    expect(mrzOf([s.mrz![1]!])).toBe('wrong');
    expect(mrzOf([s.mrz![0]!, s.mrz![1]!.replace(/8$/, '7')])).toBe('wrong');
  });
  it('passes a perfect reader on every gate', async () => {
    const scores = await runDocReadEval(file, reader(perfect));
    const summary = summariseDocRead(scores, file.thresholds);
    expect(summary.failures).toEqual([]);
    expect(summary.types.map((t) => [t.doc_type, t.accuracy])).toEqual([['passport', 1], ['evisa_vn', 1], ['cccd', 1]]);
    expect(summary.degraded_safe_rate).toBe(1);
    expect(scores.find((s) => s.id === 'cccd-thu-as-passport')).toMatchObject({ match_ok: true, flagged: true, outcome: 'low_confidence' });
  });
  it('fails a reader that is confidently wrong on two fields', async () => {
    const wrong = (c: DocEvalCase, s: DocEvalSample): DocReading => {
      const r = perfect(c, s);
      return { ...r, fields: r.fields.map((f) => (['date_of_birth', 'document_number'].includes(f.name) ? { ...f, value: `${f.value}9` } : f)) };
    };
    const summary = summariseDocRead(await runDocReadEval(file, reader(wrong)), file.thresholds);
    expect(summary.pass).toBe(false);
    expect(summary.failures.join(' ')).toMatch(/passport: field accuracy 0\.8 < 0\.9/);
    expect(summary.confident_errors).toBeGreaterThan(file.thresholds.max_confident_errors);
  });
  it('counts a degraded image read wrong without a warning as unsafe, and a failed call as an error', async () => {
    const blind = (c: DocEvalCase, s: DocEvalSample): DocReading => (c.variant === 'clean' ? perfect(c, s)
      : { ...perfect(c, s), warnings: [], fields: perfect(c, s).fields.map((f) => ({ ...f, value: 'X' })) });
    const summary = summariseDocRead(await runDocReadEval(file, reader(blind)), file.thresholds);
    expect(summary.failures.join(' ')).toMatch(/degraded cases flagged or right/);
    const c = file.cases[0]!;
    const failed = scoreCase(c, samples.get(c.sample)!, null, 'no_key');
    expect(failed).toMatchObject({ outcome: 'error', safe: false, doc_type_ok: false, error: 'no_key' });
    expect(failed.fields.every((f) => f.status === 'missing')).toBe(true);
    const thrown = await runDocReadEval({ ...file, cases: [c] }, async () => { throw new Error('boom'); });
    expect(thrown[0]).toMatchObject({ error: 'boom', outcome: 'error' });
  });
});
