import { invalid } from '../env';
import { redact } from './evidence';

/**
 * The automated test report a delivery carries (RT-0193, ADR 0037): the command that ran and its counts, so the
 * acceptance check reads real results instead of a claim in prose. Stored as JSON in requests.test_report.
 */

const MAX_FAILURES = 20;
const MAX_COUNT = 10_000_000;

export interface TestFailure { name: string; message: string }
export interface TestReport {
  command: string;
  passed: number;
  failed: number;
  skipped?: number;
  failures?: TestFailure[];
  ran_at?: string;
}

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function count(value: unknown, field: string, required: boolean): number | undefined {
  if (value === undefined || value === null) {
    if (required) throw invalid(`tests.${field} là bắt buộc.`, { [`tests.${field}`]: 'Số nguyên không âm.' });
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_COUNT) {
    throw invalid(`tests.${field} phải là số nguyên không âm.`, { [`tests.${field}`]: 'Số nguyên không âm.' });
  }
  return value;
}

/**
 * Validates the optional `tests` object of a delivery. Undefined or null = no report; anything malformed is refused
 * so a wrong report never reaches the acceptance check. Text is clipped and key-shaped strings are masked.
 */
export function parseTestReport(input: unknown): TestReport | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw invalid('tests phải là một đối tượng.');
  const raw = input as Record<string, unknown>;
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  if (!command) throw invalid('tests.command là bắt buộc.', { 'tests.command': 'Lệnh kiểm thử đã chạy.' });
  const report: TestReport = {
    command: clip(redact(command), 500),
    passed: count(raw.passed, 'passed', true)!,
    failed: count(raw.failed, 'failed', true)!,
  };
  const skipped = count(raw.skipped, 'skipped', false);
  if (skipped !== undefined) report.skipped = skipped;
  if (raw.failures !== undefined && raw.failures !== null) {
    if (!Array.isArray(raw.failures)) throw invalid('tests.failures phải là một danh sách.');
    report.failures = raw.failures.slice(0, MAX_FAILURES).map((item, index) => {
      if (!item || typeof item !== 'object') throw invalid(`tests.failures[${index}] phải là { name, message }.`);
      const failure = item as Record<string, unknown>;
      return {
        name: clip(redact(String(failure.name ?? '').trim()), 200),
        message: clip(redact(String(failure.message ?? '').trim()), 1000),
      };
    });
  }
  if (raw.ran_at !== undefined && raw.ran_at !== null) {
    if (typeof raw.ran_at !== 'string' || raw.ran_at.length > 40 || Number.isNaN(Date.parse(raw.ran_at))) {
      throw invalid('tests.ran_at phải là thời điểm ISO.', { 'tests.ran_at': 'Ví dụ 2026-11-19T10:00:00+07:00.' });
    }
    report.ran_at = raw.ran_at;
  }
  return report;
}

/** Reads a stored report back; a row that is not valid JSON reads as none (logged, never thrown at a reader). */
export function readTestReport(stored: unknown): TestReport | null {
  if (typeof stored !== 'string' || !stored) return null;
  try {
    return JSON.parse(stored) as TestReport;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'test_report_unreadable', error: String(error) }));
    return null;
  }
}

/** The report as Markdown lines for the acceptance check. */
export function testReportLines(report: TestReport): string[] {
  const lines = [
    `- Lệnh: \`${report.command}\``,
    `- Đạt: ${report.passed}; lỗi: ${report.failed}${report.skipped !== undefined ? `; bỏ qua: ${report.skipped}` : ''}`,
  ];
  if (report.ran_at) lines.push(`- Chạy lúc: ${report.ran_at}`);
  for (const failure of report.failures ?? []) lines.push(`- Lỗi: ${failure.name} — ${failure.message}`);
  return lines;
}
