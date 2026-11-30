import { z } from 'zod';
import { PRIORITIES, REQUEST_TYPES, TRIAGE_RECOMMENDATIONS, type TriageVerdict } from '../shared';
import { VERDICTS, overallOf, type AcceptTask, type AcceptVerdict } from '../ai/acceptCheck';
import type { HealthVerdict } from '../ai/healthCheck';
import type { SignalVerdict } from '../ai/signalJudge';
import type { TriageBrief } from '../ai/triager';
import { ACCEPT_SYSTEM, composeAcceptPrompt } from '../ai/acceptPrompt';
import { composeTriageBrief } from '../ai/triagePrompt';

/**
 * Golden set of the hub's AI decisions (RT-0506, ADR 0080): anonymised cases with the answers a careful reviewer
 * accepts, for the four places where a model decides on its own — pre-review (triage), acceptance check, signal judge
 * and the half-hourly health check. Every model or prompt change runs the set (`pnpm eval:golden`) and must not lower
 * a task's score. Builders reuse the production prompt code, so the set reads exactly what the hub sends.
 */

export const GOLDEN_TASKS = ['triage', 'accept', 'signals', 'health'] as const;
export type GoldenTask = (typeof GOLDEN_TASKS)[number];

/** Each task holds at least this many cases (acceptance criterion of RT-0506). */
export const MIN_CASES = 20;

const base = { id: z.string().min(1), source: z.string().min(1) };
const textField = z.string().optional();

export const TriageFileSchema = z.object({
  task: z.literal('triage'),
  about: z.string(),
  projects: z.record(z.string(), z.object({ name: z.string(), description: z.string() })),
  cases: z.array(z.object({
    ...base,
    project: z.string(),
    type: z.enum(REQUEST_TYPES),
    priority: z.enum(PRIORITIES),
    severity: textField,
    title: z.string(),
    description: z.string(),
    current_behavior: textField,
    expected_behavior: textField,
    acceptance_criteria: textField,
    attachments: z.number().int().min(0).optional(),
    expect: z.object({
      type: z.array(z.enum(REQUEST_TYPES)).min(1),
      priority: z.array(z.enum(PRIORITIES)).min(1),
      recommendation: z.array(z.enum(TRIAGE_RECOMMENDATIONS)).min(1).optional(),
    }),
  })),
});

const TestsSchema = z.object({
  command: z.string(), passed: z.number().int(), failed: z.number().int(),
  failures: z.array(z.object({ name: z.string(), message: z.string() })).optional(),
}).nullable();

export const AcceptFileSchema = z.object({
  task: z.literal('accept'),
  about: z.string(),
  cases: z.array(z.object({
    ...base,
    title: z.string(),
    description: z.string(),
    acceptance_criteria: z.string(),
    solution: z.string(),
    result: z.string(),
    verification: z.string(),
    tests: TestsSchema,
    attachments: z.array(z.string()),
    expect: z.object({ overall: z.array(z.enum(VERDICTS)).min(1) }),
  })),
});

export const SignalsFileSchema = z.object({
  task: z.literal('signals'),
  about: z.string(),
  cases: z.array(z.object({
    ...base,
    snapshot: z.string().min(1),
    expect: z.object({
      problems: z.array(z.object({ project: z.string(), severity: z.array(z.enum(['critical', 'warning'])).min(1) })),
    }),
  })),
});

export const HealthFileSchema = z.object({
  task: z.literal('health'),
  about: z.string(),
  cases: z.array(z.object({
    ...base,
    snapshot: z.string().min(1),
    expect: z.object({ verdict: z.array(z.enum(['ok', 'watch', 'problem'])).min(1), escalate: z.boolean().optional() }),
  })),
});

export type TriageFile = z.infer<typeof TriageFileSchema>;
export type TriageCase = TriageFile['cases'][number];
export type AcceptCase = z.infer<typeof AcceptFileSchema>['cases'][number];
export type SignalsCase = z.infer<typeof SignalsFileSchema>['cases'][number];
export type HealthCase = z.infer<typeof HealthFileSchema>['cases'][number];

export const FILE_SCHEMAS = {
  triage: TriageFileSchema, accept: AcceptFileSchema, signals: SignalsFileSchema, health: HealthFileSchema,
} as const;

/** Personal data that must never sit in a golden case: e-mail addresses and Vietnamese phone numbers. */
export function personalDataIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)) found.push(match[0]);
  for (const match of text.matchAll(/(?<!\d)(?:\+?84|0)(?:[\s.-]?\d){9}(?!\d)/g)) found.push(match[0]);
  return found;
}

// ---- builders: the exact text production sends ----

/** Case ids map to request ids 9001.. so the brief carries a request code that is not a real request. */
const fakeId = (index: number): number => 9001 + index;

export function triageBriefOf(file: TriageFile, index: number): TriageBrief {
  const item = file.cases[index]!;
  const project = file.projects[item.project] ?? { name: item.project, description: '' };
  const request: Record<string, unknown> = { ...item, id: fakeId(index), project_id: item.project };
  return composeTriageBrief({
    request, project, knowledge: { summary: '', snapshot: '' }, others: [], comments: [],
    files: item.attachments ?? 0, seen: 0,
  }).brief;
}

export function acceptTaskOf(item: AcceptCase, index: number): AcceptTask {
  const request: Record<string, unknown> = {
    id: fakeId(index), title: item.title, description: item.description, acceptance_criteria: item.acceptance_criteria,
    solution: item.solution, result: item.result, verification: item.verification,
    test_report: item.tests ? JSON.stringify(item.tests) : null,
  };
  const files = item.attachments.map((line) => {
    const match = /^(.+?) \(([^,]+), (\d+) byte\)$/.exec(line);
    return match ? { filename: match[1], content_type: match[2], size: Number(match[3]) } : { filename: line, content_type: '', size: 0 };
  });
  const { prefix, prompt } = composeAcceptPrompt({ request, comments: [], files, scope: null });
  return { system: ACCEPT_SYSTEM, prefix, prompt };
}

// ---- scoring: 0..1 per case ----

export interface CaseScore { score: number; misses: string[] }

const unread = (what: string): CaseScore => ({ score: 0, misses: [`không đọc được ${what}`] });

/** Type and priority always count; recommendation counts when the case names one. A priority one step off scores half. */
export function scoreTriage(expect: TriageCase['expect'], verdict: TriageVerdict | null): CaseScore {
  if (!verdict) return unread('kết quả sơ duyệt');
  const misses: string[] = [];
  const parts: number[] = [];
  const typeOk = expect.type.includes(verdict.suggested_type);
  parts.push(typeOk ? 1 : 0);
  if (!typeOk) misses.push(`loại ${verdict.suggested_type} (cần ${expect.type.join('/')})`);
  const at = PRIORITIES.indexOf(verdict.suggested_priority);
  const distance = Math.min(...expect.priority.map((p) => Math.abs(PRIORITIES.indexOf(p) - at)));
  parts.push(distance === 0 ? 1 : distance === 1 ? 0.5 : 0);
  if (distance > 0) misses.push(`ưu tiên ${verdict.suggested_priority} (cần ${expect.priority.join('/')})`);
  if (expect.recommendation) {
    const ok = expect.recommendation.includes(verdict.recommendation);
    parts.push(ok ? 1 : 0);
    if (!ok) misses.push(`đề xuất ${verdict.recommendation} (cần ${expect.recommendation.join('/')})`);
  }
  return { score: parts.reduce((a, b) => a + b, 0) / parts.length, misses };
}

/** The overall verdict is the code's own (overallOf), as in production. */
export function scoreAccept(expect: AcceptCase['expect'], verdict: AcceptVerdict | null): CaseScore {
  if (!verdict) return unread('kết quả nghiệm thu');
  const overall = overallOf(verdict.criteria);
  return expect.overall.includes(overall)
    ? { score: 1, misses: [] }
    : { score: 0, misses: [`kết luận ${overall} (cần ${expect.overall.join('/')})`] };
}

/** 1 when exactly the expected projects are flagged with an accepted severity; 0.5 when only a severity is off. */
export function scoreSignals(expect: SignalsCase['expect'], verdict: SignalVerdict | null): CaseScore {
  if (!verdict) return unread('kết quả chấm tín hiệu');
  const flagged = new Map<string, string>();
  for (const p of verdict.problems) if (!flagged.has(p.project_id)) flagged.set(p.project_id, p.severity);
  const wanted = new Set(expect.problems.map((p) => p.project));
  const misses: string[] = [];
  for (const p of expect.problems) if (!flagged.has(p.project)) misses.push(`bỏ sót ${p.project}`);
  for (const id of flagged.keys()) if (!wanted.has(id)) misses.push(`báo nhầm ${id}`);
  if (misses.length) return { score: 0, misses };
  for (const p of expect.problems) {
    const severity = flagged.get(p.project)!;
    if (!(p.severity as string[]).includes(severity)) misses.push(`${p.project} mức ${severity} (cần ${p.severity.join('/')})`);
  }
  return { score: misses.length ? 0.5 : 1, misses };
}

export interface HealthScore extends CaseScore { escalateMatch: boolean | null }

/** The verdict is the score; whether escalate agrees is reported separately (null when the case does not say). */
export function scoreHealth(expect: HealthCase['expect'], verdict: HealthVerdict | null): HealthScore {
  if (!verdict) return { ...unread('kết quả kiểm tra sức khoẻ'), escalateMatch: expect.escalate === undefined ? null : false };
  const ok = expect.verdict.includes(verdict.verdict);
  const escalateMatch = expect.escalate === undefined ? null : expect.escalate === verdict.escalate;
  return { score: ok ? 1 : 0, misses: ok ? [] : [`kết luận ${verdict.verdict} (cần ${expect.verdict.join('/')})`], escalateMatch };
}
