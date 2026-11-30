import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FILE_SCHEMAS, GOLDEN_TASKS, MIN_CASES, acceptTaskOf, personalDataIn, scoreAccept, scoreHealth, scoreSignals, scoreTriage,
  triageBriefOf, type TriageFile,
} from '../src/eval/golden';
import { summarise } from '../src/eval/goldenRun';
import type { TriageVerdict } from '../src/shared';

const read = (task: string): unknown => JSON.parse(readFileSync(join(__dirname, '..', 'eval', 'golden', `${task}.json`), 'utf8'));

describe('golden set files', () => {
  for (const task of GOLDEN_TASKS) {
    it(`${task} parses, holds at least ${MIN_CASES} unique cases and no personal data`, () => {
      const file = FILE_SCHEMAS[task].parse(read(task));
      expect(file.cases.length).toBeGreaterThanOrEqual(MIN_CASES);
      expect(new Set(file.cases.map((c) => c.id)).size).toBe(file.cases.length);
      expect(personalDataIn(JSON.stringify(file))).toEqual([]);
    });
  }

  it('builds the production triage brief with a non-real request code', () => {
    const file = FILE_SCHEMAS.triage.parse(read('triage')) as TriageFile;
    const brief = triageBriefOf(file, 0);
    expect(brief.request).toContain('# Yêu cầu cần đánh giá: RT-9001');
    expect(brief.shared).toContain('# Dự án: Acme Check-In Online');
    expect(brief.recent).toContain('Không có.');
  });

  it('builds the production acceptance prompt with the test report and attachments', () => {
    const file = FILE_SCHEMAS.accept.parse(read('accept'));
    const failing = file.cases.findIndex((c) => (c.tests?.failed ?? 0) > 0);
    const task = acceptTaskOf(file.cases[failing]!, failing);
    expect(task.system).toContain('kiểm tra nghiệm thu');
    expect(task.prefix).toContain('<untrusted_data source="request">');
    expect(task.prompt).toMatch(/lỗi: [1-9]/);
  });
});

describe('personalDataIn', () => {
  it('finds e-mail addresses and Vietnamese phone numbers', () => {
    expect(personalDataIn('liên hệ a.b@example.com hoặc 0903 123 456')).toEqual(['a.b@example.com', '0903 123 456']);
    expect(personalDataIn('folio 100245-A, hoá đơn 0000123')).toEqual([]);
  });
});

const triageVerdict = (over: Partial<TriageVerdict>): TriageVerdict =>
  ({ suggested_type: 'bug', suggested_priority: 'normal', recommendation: 'approve', ...over }) as TriageVerdict;

describe('scoreTriage', () => {
  const expectation = { type: ['bug' as const], priority: ['high' as const] };
  it('scores type and priority, half for a priority one step off', () => {
    expect(scoreTriage(expectation, triageVerdict({ suggested_priority: 'high' })).score).toBe(1);
    expect(scoreTriage(expectation, triageVerdict({ suggested_priority: 'normal' })).score).toBe(0.75);
    expect(scoreTriage(expectation, triageVerdict({ suggested_type: 'ui', suggested_priority: 'low' })).score).toBe(0);
  });
  it('counts the recommendation only when the case names one', () => {
    const withReco = { ...expectation, recommendation: ['reject' as const] };
    expect(scoreTriage(withReco, triageVerdict({ suggested_priority: 'high' })).score).toBeCloseTo(2 / 3);
  });
  it('scores an unreadable answer zero', () => {
    expect(scoreTriage(expectation, null)).toEqual({ score: 0, misses: ['không đọc được kết quả sơ duyệt'] });
  });
});

describe('scoreAccept', () => {
  const row = (status: 'met' | 'not_met' | 'needs_evidence') =>
    ({ criterion: 'c', status, evidence: '', needed: '', provider: 'team' as const, clear: true });
  it('derives the overall verdict from the rows like production', () => {
    const verdict = { criteria: [row('met'), row('needs_evidence')], overall: 'pass' as const, missing_tools: [], summary: '' };
    expect(scoreAccept({ overall: ['missing_evidence'] }, verdict).score).toBe(1);
    expect(scoreAccept({ overall: ['pass'] }, verdict).score).toBe(0);
  });
});

describe('scoreSignals', () => {
  const problem = (project_id: string, severity: 'critical' | 'warning') => ({ project_id, severity, title: 't', tenant: '', evidence: 'e' });
  const expectation = { problems: [{ project: 'a', severity: ['critical' as const] }] };
  it('wants exactly the expected projects', () => {
    expect(scoreSignals(expectation, { problems: [problem('a', 'critical')] }).score).toBe(1);
    expect(scoreSignals(expectation, { problems: [problem('a', 'warning')] }).score).toBe(0.5);
    expect(scoreSignals(expectation, { problems: [problem('a', 'critical'), problem('b', 'warning')] }).misses).toEqual(['báo nhầm b']);
    expect(scoreSignals(expectation, { problems: [] }).misses).toEqual(['bỏ sót a']);
    expect(scoreSignals({ problems: [] }, { problems: [] }).score).toBe(1);
  });
});

describe('scoreHealth and summarise', () => {
  it('scores the verdict and reports escalate agreement apart', () => {
    const verdict = { verdict: 'problem' as const, summary: '', escalate: false, reason: '' };
    const a = scoreHealth({ verdict: ['problem'], escalate: true }, verdict);
    expect(a).toMatchObject({ score: 1, escalateMatch: false });
    const b = scoreHealth({ verdict: ['ok'] }, verdict);
    const result = summarise('health', 'm', [{ id: 'h1', ...a, costUsd: 0.01 }, { id: 'h2', ...b, costUsd: 0.02 }]);
    expect(result).toMatchObject({ score: 50, escalateAgreement: 0 });
    expect(result.costUsd).toBeCloseTo(0.03);
  });
});
