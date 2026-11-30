import { describe, expect, it } from 'vitest';
import { countCases, parseTestCases } from '../src/services/testCases';

/** RT-0401: names and results of single tests from Playwright and Vitest/Jest JSON reports. */

const pw = {
  stats: { expected: 2, unexpected: 1, flaky: 1, skipped: 1 },
  suites: [{
    title: 'chat.spec.ts', file: 'chat.spec.ts',
    specs: [{ title: 'opens the page', file: 'chat.spec.ts', tests: [{ status: 'expected', results: [{ status: 'passed' }] }] }],
    suites: [{
      title: 'draft card',
      specs: [
        { title: 'shows when ready', file: 'chat.spec.ts', tests: [{ status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] }] },
        { title: 'is never pressed', file: 'chat.spec.ts', tests: [{ status: 'unexpected', results: [{ status: 'failed' }] }] },
        { title: 'later', file: 'chat.spec.ts', tests: [{ status: 'skipped', results: [] }] },
      ],
      suites: [{ title: 'deep', specs: [{ title: 'two projects', file: 'chat.spec.ts', tests: [{ projectName: 'desktop', status: 'expected' }, { projectName: 'mobile', results: [{ status: 'timedOut' }] }] }] }],
    }],
  }],
};

describe('parseTestCases', () => {
  it('reads nested Playwright suites with flaky, skipped and per-project tests', () => {
    const parsed = parseTestCases(JSON.stringify(pw))!;
    expect(parsed.kind).toBe('playwright');
    expect(parsed.cases).toEqual([
      { file: 'chat.spec.ts', name: 'opens the page', status: 'passed' },
      { file: 'chat.spec.ts', name: 'draft card › shows when ready', status: 'flaky' },
      { file: 'chat.spec.ts', name: 'draft card › is never pressed', status: 'failed' },
      { file: 'chat.spec.ts', name: 'draft card › later', status: 'skipped' },
      { file: 'chat.spec.ts', name: 'draft card › deep › two projects [desktop]', status: 'passed' },
      { file: 'chat.spec.ts', name: 'draft card › deep › two projects [mobile]', status: 'failed' },
    ]);
    expect(countCases(parsed.cases)).toEqual({ passed: 2, failed: 2, flaky: 1, skipped: 1 });
  });

  it('reads a Vitest or Jest JSON report', () => {
    const parsed = parseTestCases(JSON.stringify({
      testResults: [{ name: '/repo/test/a.test.ts', assertionResults: [
        { fullName: 'chat refuses injection', status: 'passed' },
        { title: 'caps turns', ancestorTitles: ['chat', 'limits'], status: 'failed' },
        { title: 'todo one', status: 'todo' }, { title: 'pending one', status: 'pending' },
      ] }],
    }))!;
    expect(parsed.kind).toBe('vitest');
    expect(parsed.cases.map((c) => [c.name, c.status])).toEqual([
      ['chat refuses injection', 'passed'], ['chat limits caps turns', 'failed'], ['todo one', 'skipped'], ['pending one', 'skipped'],
    ]);
    expect(parsed.cases[0]!.file).toBe('/repo/test/a.test.ts');
  });

  it('returns null for anything that is not a report', () => {
    for (const text of ['not json', '[]', 'null', '42', '{"a":1}', '{"suites":"x"}', '']) expect(parseTestCases(text)).toBeNull();
  });
});
