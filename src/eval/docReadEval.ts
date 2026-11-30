import { z } from 'zod';
import { FIELD_NAMES, WARNINGS, type DocReadOutcome } from '../ai/docRead';

/**
 * Scorer of the document-reader golden set (RT-1684, ADR 0176). eval/doc-read/cases.json holds SYNTHETIC samples (the
 * values printed on each rendered image) and the cases that show them to the reader (clean, blurred, glare, wrong type).
 * The scorer compares a reading with the sample, field by field, and gates on: field accuracy per document type on the
 * clean cases, document-type accuracy on every case, the share of degraded cases that are flagged or still right, and
 * the number of confidently wrong values (the error a check-in clerk would not catch). It never calls a model itself:
 * the caller passes the reader (the hub's real call in scripts/doc-read-eval.ts, a fake in the tests).
 */

const EVAL_DOC_TYPES = ['passport', 'evisa_vn', 'cccd'] as const;
const VARIANTS = ['clean', 'blur', 'glare'] as const;
/** A wrong value at or above this confidence is a confident error (the reader's own escalation threshold). */
const CONFIDENT = 0.85;

const fieldMap = z.record(z.string(), z.string().min(1)).refine(
  (fields) => Object.keys(fields).every((k) => (FIELD_NAMES as readonly string[]).includes(k)),
  { message: `field names must be among ${FIELD_NAMES.join(', ')}` },
);
const sampleSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  doc_type: z.enum(EVAL_DOC_TYPES),
  fields: fieldMap,
  mrz: z.array(z.string().length(44)).length(2).optional(),
  print: z.record(z.string(), z.string()).optional(),
});
const caseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  sample: z.string(),
  variant: z.enum(VARIANTS),
  expected: z.enum(['passport', 'evisa_vn', 'cccd', 'any']),
  warnings_any: z.array(z.enum(WARNINGS)).optional(),
});
const unit = z.number().min(0).max(1);
export const DOC_EVAL_FILE = z.object({
  version: z.literal(1),
  note: z.string(),
  thresholds: z.object({ field_accuracy: unit, doc_type_accuracy: unit, degraded_safe_rate: unit, max_confident_errors: z.number().int().min(0) }),
  samples: z.array(sampleSchema).min(1),
  cases: z.array(caseSchema).min(1),
}).superRefine((file, ctx) => {
  const ids = new Set(file.samples.map((s) => s.id));
  if (ids.size !== file.samples.length) ctx.addIssue({ code: 'custom', message: 'sample ids must be unique' });
  if (new Set(file.cases.map((c) => c.id)).size !== file.cases.length) ctx.addIssue({ code: 'custom', message: 'case ids must be unique' });
  for (const c of file.cases) if (!ids.has(c.sample)) ctx.addIssue({ code: 'custom', message: `case ${c.id}: unknown sample ${c.sample}` });
});
export type DocEvalFile = z.infer<typeof DOC_EVAL_FILE>;
export type DocEvalSample = DocEvalFile['samples'][number];
export type DocEvalCase = DocEvalFile['cases'][number];
type DocEvalThresholds = DocEvalFile['thresholds'];

/** The rendered image a case shows: one per sample and variant. */
export const imageName = (c: Pick<DocEvalCase, 'sample' | 'variant'>): string => `${c.sample}-${c.variant}.jpg`;
/** A clean case: an unspoiled image of the expected type. Only these count toward field accuracy. */
const isClean = (c: DocEvalCase, s: DocEvalSample): boolean => c.variant === 'clean' && (c.expected === 'any' || c.expected === s.doc_type);

const SEX: Record<string, string> = { M: 'M', MALE: 'M', NAM: 'M', F: 'F', FEMALE: 'F', NỮ: 'F', NU: 'F' };
const NATIONALITY: Record<string, string> = { UTOPIA: 'UTO', 'VIỆT NAM': 'VNM', 'VIET NAM': 'VNM', VIETNAM: 'VNM', VN: 'VNM', VIETNAMESE: 'VNM' };
/**
 * MRZ lines as compared: a run of fillers counts as one filler run. A model reading a photo miscounts long filler runs
 * (live run 2026-11-30: 16 instead of 15), which carries no data; every data character and check digit still has to match.
 */
const mrzKey = (lines: readonly string[]): string => lines.map((l) => l.replace(/<{3,}/g, '<<<').replace(/<+$/, '')).join('\n');
const DMY = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/;

/** A value as compared: NFC, upper case, single spaces; dates to YYYY-MM-DD, sex and nationality to codes, numbers without spaces. */
export function normalise(field: string, value: string): string {
  const v = value.normalize('NFC').trim().toUpperCase().replace(/\s+/g, ' ');
  if (field.startsWith('date_') || field.startsWith('entry_valid')) {
    const m = DMY.exec(v);
    return m ? `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}` : v;
  }
  if (field === 'sex') return SEX[v.split(/[\s/]+/)[0] ?? v] ?? v;
  if (field === 'nationality') return NATIONALITY[v] ?? v;
  if (field === 'document_number' || field === 'visa_number' || field === 'personal_number') return v.replace(/[\s-]/g, '');
  return v.replace(/[.,;]+$/, '');
}

type FieldStatus = 'correct' | 'missing' | 'wrong';
interface FieldScore { name: string; status: FieldStatus; confident: boolean }
interface CaseScore {
  id: string; doc_type: string; variant: string; clean: boolean;
  doc_type_ok: boolean; match_ok: boolean; flagged: boolean; safe: boolean;
  fields: FieldScore[]; outcome: string; escalated: boolean; costUsd: number; error?: string;
}

/** One case against its sample. A null outcome (the call failed) scores every field missing; the error is kept. */
export function scoreCase(c: DocEvalCase, s: DocEvalSample, outcome: DocReadOutcome | null, error?: string): CaseScore {
  const reading = outcome?.reading;
  const fields: FieldScore[] = Object.entries(s.fields).map(([name, expected]) => {
    const got = reading?.fields.find((f) => f.name === name);
    if (!got) return { name, status: 'missing', confident: false };
    const ok = normalise(name, got.value) === normalise(name, expected);
    return { name, status: ok ? 'correct' : 'wrong', confident: !ok && got.confidence >= CONFIDENT };
  });
  if (s.mrz) {
    const mrz = reading?.mrz ?? [];
    fields.push({ name: 'mrz', status: !mrz.length ? 'missing' : mrzKey(mrz) === mrzKey(s.mrz) ? 'correct' : 'wrong', confident: false });
  }
  const wantMatch = c.expected === 'any' || c.expected === s.doc_type;
  const docTypeOk = reading?.doc_type === s.doc_type;
  const matchOk = !!outcome && outcome.expected_match === wantMatch;
  const flagged = !!outcome && (outcome.outcome !== 'ok' || (c.warnings_any ?? []).some((w) => reading!.warnings.includes(w)));
  const allRight = fields.every((f) => f.status === 'correct');
  return {
    id: c.id, doc_type: s.doc_type, variant: c.variant, clean: isClean(c, s),
    doc_type_ok: docTypeOk, match_ok: matchOk, flagged, safe: !!outcome && (flagged || (allRight && matchOk && docTypeOk)),
    fields, outcome: outcome?.outcome ?? 'error', escalated: outcome?.escalated ?? false, costUsd: outcome?.costUsd ?? 0,
    ...(error ? { error } : {}),
  };
}

type DocReader = (c: DocEvalCase, s: DocEvalSample) => Promise<DocReadOutcome>;

/** Runs every case through `read` (a few at a time) and scores it. A failed call is scored, with its error, never dropped. */
export async function runDocReadEval(file: DocEvalFile, read: DocReader, concurrency = 3): Promise<CaseScore[]> {
  const samples = new Map(file.samples.map((s) => [s.id, s]));
  const out: CaseScore[] = new Array(file.cases.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < file.cases.length) {
      const i = next++;
      const c = file.cases[i]!;
      const s = samples.get(c.sample)!;
      try {
        out[i] = scoreCase(c, s, await read(c, s));
      } catch (error) {
        out[i] = scoreCase(c, s, null, error instanceof Error ? error.message : String(error));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, file.cases.length)) }, worker));
  return out;
}

interface FieldTally { name: string; correct: number; total: number }
interface TypeSummary { doc_type: string; cases: number; accuracy: number; fields: FieldTally[] }
interface DocEvalSummary {
  types: TypeSummary[]; doc_type_accuracy: number; degraded_cases: number; degraded_safe_rate: number;
  confident_errors: number; errors: number; costUsd: number; failures: string[]; pass: boolean;
}

const ratio = (a: number, b: number): number => (b ? Math.round((a / b) * 1000) / 1000 : 1);

/** Per-field accuracy per document type (clean cases) plus the gates; `failures` names every gate missed. */
export function summariseDocRead(scores: CaseScore[], thresholds: DocEvalThresholds): DocEvalSummary {
  const types: TypeSummary[] = EVAL_DOC_TYPES.map((docType) => {
    const clean = scores.filter((s) => s.clean && s.doc_type === docType);
    const tallies = new Map<string, FieldTally>();
    for (const f of clean.flatMap((s) => s.fields)) {
      const t = tallies.get(f.name) ?? { name: f.name, correct: 0, total: 0 };
      t.total += 1;
      if (f.status === 'correct') t.correct += 1;
      tallies.set(f.name, t);
    }
    const fields = [...tallies.values()];
    const correct = fields.reduce((n, f) => n + f.correct, 0);
    const total = fields.reduce((n, f) => n + f.total, 0);
    return { doc_type: docType, cases: clean.length, accuracy: ratio(correct, total), fields };
  }).filter((t) => t.cases > 0);
  const degraded = scores.filter((s) => !s.clean);
  const summary = {
    types,
    doc_type_accuracy: ratio(scores.filter((s) => s.doc_type_ok).length, scores.length),
    degraded_cases: degraded.length,
    degraded_safe_rate: ratio(degraded.filter((s) => s.safe).length, degraded.length),
    confident_errors: scores.reduce((n, s) => n + s.fields.filter((f) => f.confident).length, 0),
    errors: scores.filter((s) => s.error).length,
    costUsd: scores.reduce((n, s) => n + s.costUsd, 0),
  };
  const failures = [
    ...types.filter((t) => t.accuracy < thresholds.field_accuracy).map((t) => `${t.doc_type}: field accuracy ${t.accuracy} < ${thresholds.field_accuracy}`),
    ...(summary.doc_type_accuracy < thresholds.doc_type_accuracy ? [`document type accuracy ${summary.doc_type_accuracy} < ${thresholds.doc_type_accuracy}`] : []),
    ...(summary.degraded_safe_rate < thresholds.degraded_safe_rate ? [`degraded cases flagged or right ${summary.degraded_safe_rate} < ${thresholds.degraded_safe_rate}`] : []),
    ...(summary.confident_errors > thresholds.max_confident_errors ? [`confident errors ${summary.confident_errors} > ${thresholds.max_confident_errors}`] : []),
  ];
  return { ...summary, failures, pass: failures.length === 0 };
}

const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;

/** The printed report: a table per document type, then every case that is not fully right. Holds no image, only synthetic values' names. */
export function formatDocReadReport(summary: DocEvalSummary, scores: CaseScore[]): string {
  const lines: string[] = [];
  for (const t of summary.types) {
    lines.push(`\n${t.doc_type} · ${t.cases} clean case(s) · field accuracy ${pct(t.accuracy)}`);
    for (const f of t.fields) lines.push(`  ${f.name.padEnd(18)} ${String(f.correct).padStart(2)}/${f.total}  ${pct(ratio(f.correct, f.total))}`);
  }
  lines.push(`\nDocument type: ${pct(summary.doc_type_accuracy)} · degraded flagged or right: ${pct(summary.degraded_safe_rate)} of ${summary.degraded_cases} · confident errors: ${summary.confident_errors} · failed calls: ${summary.errors} · cost $${summary.costUsd.toFixed(4)}`);
  for (const s of scores) {
    const misses = s.fields.filter((f) => f.status !== 'correct').map((f) => `${f.name} ${f.status}${f.confident ? ' (confident)' : ''}`);
    const notes = [
      ...(s.doc_type_ok ? [] : ['doc_type wrong']), ...(s.match_ok ? [] : ['expected_match wrong']),
      ...(!s.clean && !s.safe ? ['degraded and not flagged'] : []), ...misses,
    ];
    if (notes.length || s.error) lines.push(`  ${s.id} [${s.outcome}${s.escalated ? ', escalated' : ''}] ${notes.join('; ')}${s.error ? ` · error: ${s.error.slice(0, 160)}` : ''}`);
  }
  lines.push(summary.pass ? '\nPASS' : `\nFAIL: ${summary.failures.join(' · ')}`);
  return lines.join('\n');
}
