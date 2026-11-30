/**
 * Parsers for the test reports attached to a delivery (RT-0401): the name and pass/fail of every single test, from a
 * Playwright JSON report or a Vitest/Jest JSON report. Pure: no storage, no network. Anything else is not a report.
 */

export type CaseStatus = 'passed' | 'failed' | 'flaky' | 'skipped';
export const CASE_STATUSES: readonly CaseStatus[] = ['passed', 'failed', 'flaky', 'skipped'];
export interface TestCase { file: string; name: string; status: CaseStatus }
export interface ParsedCases { kind: 'playwright' | 'vitest'; cases: TestCase[] }

const SEPARATOR = ' › ';

interface PwTest { status?: string; projectName?: string; results?: Array<{ status?: string }> }
interface PwSpec { title?: string; file?: string; tests?: PwTest[] }
interface PwSuite { title?: string; file?: string; specs?: PwSpec[]; suites?: PwSuite[] }

function pwStatus(test: PwTest): CaseStatus {
  switch (test.status) {
    case 'expected': return 'passed';
    case 'unexpected': return 'failed';
    case 'flaky': return 'flaky';
    case 'skipped': return 'skipped';
    default: {
      const last = test.results?.[test.results.length - 1]?.status;
      if (last === 'passed') return 'passed';
      if (last === 'skipped') return 'skipped';
      return 'failed';
    }
  }
}

function pwCases(suites: PwSuite[] | undefined, trail: string[], file: string, out: TestCase[]): void {
  for (const suite of suites ?? []) {
    const here = suite.file || file;
    // The top-level suite of a file is titled with the file name: it is the file, not part of the test name.
    const path = suite.title && suite.title !== here ? [...trail, suite.title] : trail;
    for (const spec of suite.specs ?? []) {
      const tests = spec.tests ?? [];
      for (const test of tests) {
        const parts = [...path, spec.title ?? ''].filter(Boolean);
        const project = tests.length > 1 && test.projectName ? ` [${test.projectName}]` : '';
        out.push({ file: spec.file || here, name: `${parts.join(SEPARATOR)}${project}`, status: pwStatus(test) });
      }
    }
    pwCases(suite.suites, path, here, out);
  }
}

interface VtAssertion { fullName?: string; title?: string; ancestorTitles?: string[]; status?: string }
interface VtFile { name?: string; assertionResults?: VtAssertion[] }

function vtStatus(status: string | undefined): CaseStatus {
  if (status === 'passed') return 'passed';
  if (status === 'failed') return 'failed';
  return 'skipped'; // pending, skipped, todo, disabled
}

/** Cases of a test report text, or null when the text is neither a Playwright nor a Vitest/Jest JSON report. */
export function parseTestCases(text: string): ParsedCases | null {
  let report: { suites?: unknown; testResults?: unknown };
  try {
    report = JSON.parse(text) as typeof report;
  } catch {
    // Any other attachment simply is not a report; the caller says so.
    return null;
  }
  if (!report || typeof report !== 'object') return null;
  if (Array.isArray(report.suites)) {
    const cases: TestCase[] = [];
    pwCases(report.suites as PwSuite[], [], '', cases);
    return { kind: 'playwright', cases };
  }
  if (Array.isArray(report.testResults)) {
    const cases: TestCase[] = [];
    for (const file of report.testResults as VtFile[]) {
      for (const test of file?.assertionResults ?? []) {
        const name = test.fullName || [...(test.ancestorTitles ?? []), test.title ?? ''].filter(Boolean).join(' ');
        cases.push({ file: String(file.name ?? ''), name, status: vtStatus(test.status) });
      }
    }
    return { kind: 'vitest', cases };
  }
  return null;
}

export function countCases(cases: readonly TestCase[]): Record<CaseStatus, number> {
  const counts: Record<CaseStatus, number> = { passed: 0, failed: 0, flaky: 0, skipped: 0 };
  for (const item of cases) counts[item.status] += 1;
  return counts;
}
