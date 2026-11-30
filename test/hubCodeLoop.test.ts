import { describe, expect, it, vi } from 'vitest';
import { nudgeFor, packTurns, stepPrompt, type Step, type Turn } from '../src/ai/codeLoop';
import { CODE_BUDGET_CEILING, DEFAULT_CODE_BUDGET, parseCodeBudget, parseJobsPerRun } from '../src/services/hubCodeBudget';
import { globRegex, listTree, readText, searchCmd, vetPlan } from '../src/services/hubCodeFull';
import { retrying, retryingRunner, transient } from '../src/services/hubCodeRetry';
import { fakeRunner } from './hubCodeKit';

// RT-1621 (ADR 0165): the pieces of the stronger hub code loop: list/search/read helpers, the plan check, the per-job
// budget setting, retry of transient errors and the prompt the model sees.

const TASK = { code: 'RT-0001', title: 'Sửa tổng', description: 'Tổng sai', criteria: '' };
const s = (v: Partial<Step>): Step => ({ action: 'read', reason: 'r', paths: [], offset: 0, limit: 0, dir: '', glob: '', pattern: '', edits: [], cmd: '', slices: [], summary: '', ...v });
const noWait = { sleep: async () => {} };

describe('hub code loop helpers (RT-1621)', () => {
  it('matches globs by segment, any depth and alternatives', () => {
    expect(globRegex('*.ts').test('src/a.ts')).toBe(true);
    expect(globRegex('*.ts').test('src/a.tsx')).toBe(false);
    expect(globRegex('src/**/*.go').test('src/x/y/z.go')).toBe(true);
    expect(globRegex('src/**/*.go').test('src/z.go')).toBe(true);
    expect(globRegex('src/*.go').test('src/x/z.go')).toBe(false);
    expect(globRegex('*.{cs,csproj}').test('App/App.csproj')).toBe(true);
  });

  it('lists a directory with a glob and summarises a long listing by sub-directory', () => {
    const tree = ['src/a.ts', 'src/b.go', 'docs/x.md', './ignored'];
    expect(listTree(tree, './src/', '*.ts')).toBe('src/a.ts');
    expect(listTree(tree, 'lib', '')).toContain('không có tệp');
    expect(listTree(tree, '', 'bad glob;')).toBe('glob không hợp lệ');
    const big = [...Array(200).keys()].flatMap((i) => [`src/a/f${i}.ts`, `src/b/f${i}.ts`]);
    const out = listTree(big, 'src', '');
    expect(out.split('\n')[0]).toContain('400 tệp');
    expect(out).toContain('src/a/ (200 tệp)');
    expect(out).toContain('src/b/ (200 tệp)');
  });

  it('builds a capped, quoted ripgrep search with a git grep fallback', () => {
    const cmd = searchCmd("it's", '*.cs');
    expect(cmd).toContain('rg -n -i --no-heading');
    expect(cmd).toContain("-g '*.cs'");
    expect(cmd).toContain("-e 'it'\\''s'");
    expect(cmd).toContain("git grep -n -i -I -E");
    expect(cmd).toContain("':(glob)**/*.cs'");
    expect(cmd.endsWith('| head -n 150')).toBe(true);
    expect(searchCmd('Total', '')).not.toContain(' -g ');
  });

  it('reads a line range with a header, the whole file without one', () => {
    const text = 'a\nb\nc\nd\ne';
    expect(readText('x.ts', text, 0, 0)).toBe('=== x.ts (5 dòng) ===\n' + text);
    expect(readText('x.ts', text, 2, 2)).toBe('=== x.ts (dòng 2-3 / 5) ===\nb\nc');
    expect(readText('x.ts', text, 4, 0)).toBe('=== x.ts (dòng 4-5 / 5) ===\nd\ne');
  });

  it('accepts a plan of 2-20 slices with goals and normalises their files', () => {
    const slice = { goal: ' Thêm hàm ', files: ['./src/a.ts', 'src/a.ts'], test: 'pnpm vitest run' };
    expect(vetPlan([slice])).toContain('ít nhất 2');
    expect(vetPlan(Array(21).fill(slice))).toContain('tối đa 20');
    expect(vetPlan([slice, { ...slice, goal: ' ' }])).toContain('cần goal');
    expect(vetPlan([slice, slice])).toEqual([{ goal: 'Thêm hàm', files: ['src/a.ts'], test: 'pnpm vitest run' }, { goal: 'Thêm hàm', files: ['src/a.ts'], test: 'pnpm vitest run' }]);
  });
});

describe('hub_code_budget and hub_code_jobs_per_run (RT-1621)', () => {
  it('defaults to 60 steps, 45 minutes, 10 USD and caps at the ceilings', () => {
    expect(parseCodeBudget('')).toEqual({ steps: 60, minutes: 45, usd: 10 });
    expect(DEFAULT_CODE_BUDGET).toEqual({ steps: 60, minutes: 45, usd: 10 });
    expect(CODE_BUDGET_CEILING).toEqual({ steps: 200, minutes: 120, usd: 40 });
    expect(parseCodeBudget('{"steps":500,"minutes":"30","usd":0.5}')).toEqual({ steps: 200, minutes: 30, usd: 0.5 });
    expect(parseCodeBudget('{"steps":80.7,"usd":99}')).toEqual({ steps: 80, minutes: 45, usd: 40 });
    expect(parseCodeBudget('{"steps":1,"minutes":-3}')).toEqual({ steps: 60, minutes: 45, usd: 10 });
  });

  it('logs and falls back to the defaults on a setting that is not a JSON object', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseCodeBudget('steps=10')).toEqual({ steps: 60, minutes: 45, usd: 10 });
    expect(parseCodeBudget('[1]')).toEqual({ steps: 60, minutes: 45, usd: 10 });
    expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('hub_code_budget_invalid'))).toHaveLength(2);
    warn.mockRestore();
  });

  it('starts 4 jobs per run by default, 1-8 when set', () => {
    expect(parseJobsPerRun('')).toBe(4);
    expect(parseJobsPerRun('2')).toBe(2);
    expect(parseJobsPerRun('20')).toBe(8);
    expect(parseJobsPerRun('0')).toBe(4);
    expect(parseJobsPerRun('x')).toBe(4);
  });
});

describe('retry of transient errors (RT-1621)', () => {
  it('reads network, 5xx and overload errors as transient, refusals as not', () => {
    expect(transient(new Error('Network connection lost.'))).toBe(true);
    expect(transient(new TypeError('fetch failed'))).toBe(true);
    expect(transient(new Error('runner /run: 503 busy'))).toBe(true);
    expect(transient(new Error('529 overloaded_error'))).toBe(true);
    expect(transient(new Error('runner /read: 404 no such job'))).toBe(false);
    expect(transient(new Error('400 invalid_request_error'))).toBe(false);
  });

  it('tries twice more with backoff, then throws the last error; a non-transient error at once', async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => { waits.push(ms); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let n = 0;
    expect(await retrying('x', async () => { n += 1; if (n < 3) throw new Error('fetch failed'); return 'ok'; }, { sleep })).toBe('ok');
    expect(waits).toEqual([2000, 6000]);
    n = 0;
    await expect(retrying('x', async () => { n += 1; throw new Error('fetch failed'); }, { sleep })).rejects.toThrow('fetch failed');
    expect(n).toBe(3);
    n = 0;
    await expect(retrying('x', async () => { n += 1; throw new Error('404 gone'); }, { sleep })).rejects.toThrow('404');
    expect(n).toBe(1);
    warn.mockRestore();
  });

  it('wraps every runner call but open', async () => {
    const fake = fakeRunner({ 'a.md': 'x' });
    let fails = 1;
    const run = fake.runner.run;
    fake.runner.run = async (...args) => { if (fails-- > 0) throw new Error('Network connection lost.'); return run(...args); };
    fake.runner.open = async () => { throw new Error('fetch failed'); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = retryingRunner(fake.runner, noWait);
    expect((await r.run('job-1', 'git diff --check', 30)).exit).toBe(0);
    await expect(r.open('job-1', new ReadableStream())).rejects.toThrow('fetch failed');
    expect(r.capacity).toBeUndefined();
    warn.mockRestore();
  });
});

describe('the step prompt (RT-1621)', () => {
  it('carries the slice focus and the nudge, and shortens old turns', () => {
    const turns: Turn[] = [...Array(12).keys()].map((i) => ({ step: s({ reason: `b${i}`, paths: [`f${i}.ts`] }), result: `R${i}` + 'x'.repeat(2000) }));
    const text = stepPrompt(TASK, ['f0.ts'], turns, { steps: 7, focus: 'Job này CHỈ làm phần 2/3', nudge: nudgeFor('end_turn') });
    expect(text).toContain('Job này CHỈ làm phần 2/3');
    expect(text).toContain('Còn 7 lượt');
    expect(text).toContain('Lưu ý: lượt trước không có bước đọc được (stop: end_turn)');
    expect(text.split('đã rút gọn')).toHaveLength(3);
    expect(text).toContain('R11' + 'x'.repeat(1999));
    expect(nudgeFor('max_tokens')).toContain('bị cắt');
  });

  it('packs the turns saved between cron ticks: old results cut as the prompt shows them, the whole kept small', () => {
    const turns: Turn[] = Array.from({ length: 14 }, (_, i) => ({ step: s({ paths: [`f${i}.ts`] }), result: 'x'.repeat(5_000) }));
    const packed = packTurns(turns);
    expect(packed).toHaveLength(14);
    expect(packed[0]!.result.length).toBeLessThan(700);
    expect(packed[13]!.result).toBe('x'.repeat(5_000));
    expect(stepPrompt(TASK, [], packed, { steps: 5 })).toBe(stepPrompt(TASK, [], turns, { steps: 5 }));
    const small = packTurns(turns, 20_000);
    expect(JSON.stringify(small).length).toBeLessThanOrEqual(20_000);
    expect(small[13]!.result).toContain('đã rút gọn khi lưu');
  });
});
