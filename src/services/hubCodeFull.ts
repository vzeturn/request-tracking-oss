import type { Env } from '../env';
import { nextStep, nudgeFor, packTurns, type Slice, type Step, type Turn } from '../ai/codeLoop';
import type { CodeTask } from '../ai/codeAgent';
import type { ModelAnswer } from '../ai/healthCheck';
import type { OpsClient } from '../ai/opsAgent';
import type { UsageRecord } from '../ai/usage';
import type { CodeRunner, RunnerFile } from './codeRunner';
import { cleanChecks, handoffReason, handoffRefusal } from './hubCodeHandoff';
import { UNREADABLE_STEP, retrying, type RetryOptions } from './hubCodeRetry';
import { MAX_REVIEWS, unsafeSqlChanges, type ReviewVerdict } from './hubCodeRisky';
import { mountedPath, readOnlyPath, repoChanges, workspaceNote, type RepoChange, type WorkspaceRepo } from './hubCodeRepos';

/**
 * Full code jobs of the hub (RT-1584, ADR 0165): the model works in a loop of vetted steps on the code runner, like a
 * cloud session would, and may change code and tests. The hub, not the model, decides which paths may change, which
 * commands run, when the loop ends and whether the result may be merged (tests passed after the last edit).
 * RT-1621: list and ripgrep search, line ranges, one nudged re-ask after an unreadable answer, transient model errors
 * retried, the step budget from hub_code_budget, and a slice plan when the request is too big for one job.
 */

export class Handoff extends Error {
  /** `policy`: the model or the hub's policy says a session must do it, so a slice plan stops at once instead of retrying. */
  constructor(message: string, readonly policy = false) { super(message); }
}

/** RT-1621: the cron tick is about to end; the loop was saved (FullDeps.save) and the next tick continues it. */
export class Pause extends Error {
  constructor(readonly step: number) { super(`paused at step ${step}`); }
}

/** RT-1621: what a full job carries from one cron tick to the next (hub_code_loops.loop). */
export interface LoopState {
  step: number; turns: Turn[]; readSet: string[]; edited: string[];
  lastEdit: number; lastGood: number; testCmd: string; tested: boolean;
  /** RT-1624: set on a risky-lane job: reviews taken so far and the findings of the last one. */
  risky?: boolean; reviews?: number; findings?: string;
  /** RT-1621 (ADR 0173): the plan hint the job started with, and the hand-backs the hub refused so far. */
  hint?: string; handoffs?: number;
  /** RT-1626: the secondary repos mounted in the workspace (hubCodeRepos.ts), with the commit each was opened at. */
  repos?: WorkspaceRepo[];
}

const MAX_READ = 6;
const MAX_EDITS = 20;
const MAX_FILES = 25;
const RUN_TIMEOUT_S = 300;
const READ_CHARS = 30_000;
const RUN_CHARS = 6_000;
const SEARCH_CHARS = 8_000;
const LIST_PATHS = 300;
const MAX_SLICES = 20;

/** Paths the hub never edits: CI, secrets, deploy, migrations, agent rules, dot-directories, lockfiles are not pushed. */
const DENY_DIR = /(^|\/)(\.[^/]+|node_modules|migrations|deploy|secrets|\.github)(\/|$)/;
/** RT-1624: a risky-lane job may also write migrations and .sql files (each checked by hubCodeRisky.unsafeSqlChanges). */
const DENY_DIR_RISKY = /(^|\/)(\.[^/]+|node_modules|deploy|secrets|\.github)(\/|$)/;
const deniedDir = (path: string, risky: boolean): boolean => (risky ? DENY_DIR_RISKY : DENY_DIR).test(path);
const DENY_FILE = /(^|\/)(CLAUDE|AGENTS|SKILL|GEMINI)\.md$|\.(pem|key|p12|pfx|env)$|(^|\/)\.env/i;
const LOCKFILE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|go\.sum|packages\.lock\.json)$/;
const lockfile = (path: string): boolean => LOCKFILE.test(path);

export function editableFull(path: string, risky = false): boolean {
  if (!path || path.length > 300 || path.startsWith('/') || path.includes('\0')) return false;
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
  return !deniedDir(path, risky) && !DENY_FILE.test(path) && !lockfile(path) && (risky || !/\.sql$/i.test(path));
}

const TOOLS = /^(pnpm|npm|npx|node|go|dotnet|mise|templ|git|rg|grep|cat|ls|sed|head|tail|wc|tsc|vitest|jest|python3?|make|cargo|corepack)\b/;
const FORBIDDEN = /\b(curl|wget|nc|ncat|ssh|scp|sudo|printenv|env|chmod|chown|eval)\b|git\s+(push|remote|config|credential|fetch|pull|clone)|\$\(|`|\.\.\/|\/etc\b|\/proc\b|~|rm\s+-[a-z]*r[a-z]*\s+(\/|\.)/;
export const commandAllowed = (cmd: string): boolean => cmd.length <= 600 && TOOLS.test(cmd.trim()) && !FORBIDDEN.test(cmd);

/** A run that proves behaviour, not only formatting or types. */
const TEST_CMD = /\b(vitest|jest|pytest|(go|dotnet|cargo|npm|pnpm|yarn)\s+(run\s+)?test|test:)/i;
const DOC_ONLY = /\.(md|mdx|txt)$/i;

const shq = (s: string): string => "'" + s.replace(/'/g, "'\\''") + "'";
const norm = (p: string): string => p.trim().replace(/^(\.\/)+/, '');

/** A file glob as a regular expression: `**` any depth, `*` and `?` within one segment, {a,b} alternatives. */
export function globRegex(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') { out += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '{') out += '(?:';
    else if (c === '}') out += ')';
    else if (c === ',' ) out += '|';
    else out += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(glob.includes('/') ? `^${out}$` : `(^|/)${out}$`);
}

const GLOB_OK = /^[A-Za-z0-9_.*?/{},@+-]{1,120}$/;

/** RT-1621 `list`: the tree under `dir` matching `glob`; a long listing is summarised by sub-directory. */
export function listTree(tree: readonly string[], dir: string, glob: string): string {
  const base = norm(dir).replace(/\/+$/, '');
  if (glob && !GLOB_OK.test(glob)) return 'glob không hợp lệ';
  const re = glob ? globRegex(glob) : null;
  const under = tree.filter((p) => (base === '' || p.startsWith(base + '/')) && (!re || re.test(p)));
  if (under.length === 0) return `(không có tệp dưới "${base || '.'}"${glob ? ` khớp ${glob}` : ''})`;
  if (under.length <= LIST_PATHS) return under.join('\n');
  const groups = new Map<string, number>();
  for (const p of under) {
    const rest = base ? p.slice(base.length + 1) : p;
    const key = rest.includes('/') ? rest.slice(0, rest.indexOf('/') + 1) : rest;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const lines = [...groups].slice(0, LIST_PATHS).map(([k, n]) => (k.endsWith('/') ? `${base ? base + '/' : ''}${k} (${n} tệp)` : `${base ? base + '/' : ''}${k}`));
  return [`${under.length} tệp; theo thư mục con (list sâu hơn hoặc thêm glob):`, ...lines].join('\n');
}

/** RT-1621 `search`: ripgrep (git grep where rg is missing), regex, case-insensitive, line numbers, capped. */
export function searchCmd(pattern: string, glob: string): string {
  const rg = `rg -n -i --no-heading --color=never --max-columns=300 --max-columns-preview --max-count=20${glob ? ' -g ' + shq(glob) : ''} -e ${shq(pattern)} .`;
  const spec = glob ? ` -- ${shq(':(glob)' + (glob.includes('/') ? glob : '**/' + glob))}` : '';
  const gg = `git grep -n -i -I -E -e ${shq(pattern)}${spec}`;
  return `if command -v rg >/dev/null 2>&1; then ${rg}; else ${gg}; fi | head -n 150`;
}

function badSearch(pattern: string, glob: string): string {
  if (!pattern || pattern.length > 200 || /[\0\n\r]/.test(pattern)) return 'pattern không hợp lệ (1-200 ký tự, một dòng)';
  if (glob && !GLOB_OK.test(glob)) return 'glob không hợp lệ';
  return '';
}

/** RT-1621 `read` with a line range: header with the range, a note when the text was cut. */
export function readText(path: string, content: string, offset: number, limit: number): string {
  const lines = content.split('\n');
  const from = Math.max(1, Math.trunc(offset) || 1);
  const count = limit > 0 ? Math.min(Math.trunc(limit), 5_000) : 0;
  const ranged = from > 1 || count > 0;
  const part = ranged ? lines.slice(from - 1, count ? from - 1 + count : undefined) : lines;
  let text = part.join('\n');
  const head = ranged ? `=== ${path} (dòng ${from}-${from + Math.max(part.length, 1) - 1} / ${lines.length}) ===` : `=== ${path} (${lines.length} dòng) ===`;
  if (text.length > READ_CHARS) text = text.slice(0, READ_CHARS) + `\n… (cắt ở ${READ_CHARS} ký tự; đọc tiếp bằng offset/limit)`;
  return `${head}\n${text}`;
}

/** RT-1621 `plan`: 2-MAX_SLICES slices, each with a goal; the text the model sees when the plan is refused. */
export function vetPlan(slices: Slice[]): Slice[] | string {
  if (slices.length < 2) return 'Từ chối plan: cần ít nhất 2 phần; việc một phần thì làm luôn.';
  if (slices.length > MAX_SLICES) return `Từ chối plan: tối đa ${MAX_SLICES} phần; gộp các phần nhỏ.`;
  const out = slices.map((s) => ({
    goal: s.goal.trim().slice(0, 600),
    files: [...new Set(s.files.map(norm).filter((p) => p && p.length <= 300))].slice(0, 20),
    test: s.test.trim().slice(0, 300),
  }));
  if (out.some((s) => !s.goal)) return 'Từ chối plan: mỗi phần cần goal.';
  return out;
}

export interface FullDeps {
  env: Env; client: OpsClient; runner: CodeRunner; jobId: string; task: CodeTask;
  spend(usage: UsageRecord | null, model: string): Promise<void>;
  budgetLeft(): void;
  /** RT-1621: steps of this job (hub_code_budget.steps). */
  steps: number;
  /** RT-1621: seconds left before the job's wall (job minutes or the cron's wall), to bound one command. */
  secondsLeft?(): number;
  /** RT-1621: the slice of a stored plan this job works on (text for the model); plan is then refused. */
  focus?: string;
  retry?: RetryOptions;
  /** RT-1621: the loop saved by an earlier tick, continued from its step. */
  resume?: LoopState;
  /** RT-1621: true when this tick must stop taking steps; the loop is then saved with `save` and Pause is thrown. */
  pauseNow?(): boolean;
  save?(state: LoopState): Promise<void>;
  /** RT-1687 (ADR 0175): called with the loop after every step (and before the first), so a dead step continues from it. */
  checkpoint?(state: LoopState): Promise<void>;
  /** RT-1624: set for a risky-lane job (money, migration, integration): its rules, path policy, SQL guard and review. */
  risky?: RiskyLane;
  /** RT-1621 (ADR 0173): the router sized the request above one job (hubCodeHandoff.planHint); shown until a plan exists. */
  hint?: string;
  /** RT-1626: secondary repos mounted at hub-repos/<dir> (hubCodeRepos.openWorkspace); none = the main repo only. */
  repos?: WorkspaceRepo[];
}
/** RT-1624: the risky lane of a job: prompt rules, and the independent review of a finished change (hubCodeRisky.ts). */
export interface RiskyLane {
  rules: string;
  /** Round 1, then 2 after the fix round; `previous`: the findings of the round before. Throws Handoff when unreadable. */
  review(out: FullOutcome, round: number, previous: string): Promise<ReviewVerdict>;
}
export interface FullOutcome {
  summary: string; changed: RunnerFile[]; diff: string; truncated: boolean;
  testCmd: string; tested: boolean; steps: number;
  /** RT-1621 (ADR 0173): implemented from the documents, to be confirmed on a real store or device (hubCodeHandoff.ts). */
  checks?: string[];
  /** RT-1626: the changed secondary repos (paths relative to each repo); `changed` then may be empty. `diff` holds all. */
  extra?: RepoChange[];
}
/** RT-1621: the model judged the request too big for one job and returned an ordered plan. */
export interface FullPlan { plan: Slice[]; steps: number }
export const isPlan = (out: FullOutcome | FullPlan): out is FullPlan => 'plan' in out;

/**
 * RT-1621 (slice 2 hook): called after the hub merged a pull request of a full job. `final` is true when the request has
 * no slice left (a whole job, or the last slice of a plan). A failing hook is logged and never undoes the merge.
 */
export interface HubCodeMerged {
  requestId: number; code: string; projectId: string; repo: string; branch: string;
  prNumber: number; prUrl: string; mergeSha: string;
  slice: { index: number; total: number } | null; final: boolean;
}
/** The merge hook (ops.ts: hubShip.shipOnMerged). Its answer, when a string, says who deploys (hubCode.mergeLine). */
export type OnMerged = (env: Env, event: HubCodeMerged) => Promise<string | null | void>;

export async function workFull(d: FullDeps): Promise<FullOutcome | FullPlan> {
  const risky = d.risky !== undefined;
  const tree = (await d.runner.tree(d.jobId)).filter((p) => !deniedDir(p, risky)).slice(0, 20_000);
  if (tree.length === 0) throw new Handoff('kho trống');
  const known = new Set(tree);
  const r = d.resume;
  const turns: Turn[] = r ? [...r.turns] : [];
  const readSet = new Set<string>(r?.readSet ?? []);
  const edited = new Set<string>(r?.edited ?? []);
  let lastEdit = r?.lastEdit ?? -1;
  let lastGood = r?.lastGood ?? -1;
  let testCmd = r?.testCmd ?? '';
  let tested = r?.tested ?? false;
  let reviews = r?.reviews ?? 0;
  let findings = r?.findings ?? '';
  const hint = r ? r.hint ?? '' : d.hint ?? '';
  let handoffs = r?.handoffs ?? 0;
  const repos = r?.repos ?? d.repos ?? [];
  const workspace = workspaceNote(repos);
  const snapshot = (step: number): LoopState => ({
    step, turns: packTurns(turns), readSet: [...readSet], edited: [...edited], lastEdit, lastGood, testCmd, tested,
    ...(risky ? { risky: true, reviews, findings } : {}),
    ...(hint ? { hint } : {}), ...(handoffs ? { handoffs } : {}), ...(repos.length ? { repos } : {}),
  });
  const ask = async (i: number, nudge?: string): Promise<ModelAnswer<Step>> => {
    d.budgetLeft();
    const ans = await retrying('model.step', () => nextStep(d.client, d.env, d.task, tree, turns, { steps: d.steps - i, focus: d.focus, nudge, rules: d.risky?.rules, hint, workspace }), d.retry);
    await d.spend(ans.usage, ans.model);
    return ans;
  };

  if (!r) await d.checkpoint?.(snapshot(0));
  for (let i = r?.step ?? 0; i < d.steps; i += 1) {
    if (d.pauseNow?.()) {
      if (!d.save) throw new Handoff('hết thời gian của lượt cron');
      await d.save(snapshot(i));
      throw new Pause(i);
    }
    let ans = await ask(i);
    // One unreadable answer (end_turn without JSON, cut off) is asked again once, with a short nudge. RT-1621 (ADR 0173):
    // a second one fails the job as a fault of the call (retried in a later tick, hubCodeRetry.ts), not a hand-back.
    if (!ans.value) ans = await ask(i, nudgeFor(ans.stop));
    const step: Step | null = ans.value;
    if (!step) throw new Error(`mô hình ${UNREADABLE_STEP} (${ans.stop})`);
    let result = '';
    if (step.action === 'handoff') {
      // RT-1621 (ADR 0173): a hand-back names what is missing; one without it is refused once.
      result = handoffRefusal(step, handoffs);
      if (!result) throw new Handoff(handoffReason(step), true);
      handoffs += 1;
    } else if (step.action === 'list') {
      result = listTree(tree, step.dir, step.glob);
    } else if (step.action === 'read') {
      const want = [...new Set(step.paths.map(norm))].filter((p) => known.has(p) || edited.has(p)).slice(0, MAX_READ);
      const files = await d.runner.read(d.jobId, want);
      for (const f of files) if (typeof f.content === 'string') readSet.add(f.path);
      result = files.map((f) => (f.content === null ? `=== ${f.path} ===\n(không đọc được: ${f.error ?? 'không có'})` : readText(f.path, f.content, step.offset, step.limit))).join('\n\n')
        || 'Không có tệp hợp lệ (đường dẫn phải có trong cây tệp; dùng list/search để tìm).';
    } else if (step.action === 'search') {
      result = badSearch(step.pattern, step.glob);
      if (!result) {
        const ran = await d.runner.run(d.jobId, searchCmd(step.pattern, step.glob), 60);
        result = ran.output.slice(0, SEARCH_CHARS) || '(không có kết quả) — thử từ khác, tên kiểu PascalCase/snake_case, một phần tên, glob khác, hoặc list thư mục.';
      }
    } else if (step.action === 'edit') {
      const errors: string[] = [];
      const ok = step.edits.slice(0, MAX_EDITS).map((e) => ({ ...e, path: norm(e.path) })).filter((e) => {
        if (!editableFull(e.path, risky)) errors.push(`${e.path}: hub không cho sửa đường dẫn này`);
        else if (readOnlyPath(e.path, repos)) errors.push(`${e.path}: repo phụ này chỉ đọc (RT-1626)`);
        else if (e.old === '' && known.has(e.path)) errors.push(`${e.path}: tệp đã có, old không được rỗng`);
        else if (e.old !== '' && !readSet.has(e.path) && !edited.has(e.path)) errors.push(`${e.path}: chưa đọc tệp này`);
        else return true;
        return false;
      });
      if (step.edits.length > MAX_EDITS) errors.push(`chỉ nhận ${MAX_EDITS} thay thế mỗi lượt`);
      const applied = ok.length ? await d.runner.edit(d.jobId, ok) : { applied: [] as string[], errors: [] };
      for (const p of applied.applied) { edited.add(p); readSet.add(p); }
      if (edited.size > MAX_FILES) throw new Handoff(`sửa quá ${MAX_FILES} tệp`);
      if (applied.applied.length) lastEdit = i;
      result = [`Đã áp dụng: ${applied.applied.join(', ') || 'không'}`, ...errors, ...applied.errors.map((e) => `${e.path}: ${e.error}`)].join('\n');
    } else if (step.action === 'run') {
      if (!commandAllowed(step.cmd)) result = 'Lệnh không được phép (chỉ pnpm/npm/node/go/dotnet/git đọc/rg... trong kho, không mạng ngoài, không đọc môi trường).';
      else {
        const left = d.secondsLeft ? Math.floor(d.secondsLeft()) - 30 : RUN_TIMEOUT_S;
        const ran = await d.runner.run(d.jobId, step.cmd, Math.max(30, Math.min(RUN_TIMEOUT_S, left)));
        result = `exit ${ran.exit ?? 'timeout'} (${ran.ms} ms)\n${ran.output.slice(-RUN_CHARS)}`;
        if (ran.exit === 0 && (TEST_CMD.test(step.cmd) || /git diff --check/.test(step.cmd))) {
          lastGood = i;
          testCmd = step.cmd;
          tested = TEST_CMD.test(step.cmd);
        }
      }
    } else if (step.action === 'plan') {
      if (d.focus) result = 'Từ chối plan: job này làm một phần của kế hoạch đã có; chỉ làm đúng phần hiện tại.';
      else if (edited.size > 0) result = 'Từ chối plan: đã sửa tệp trong job này; làm xong phần đã sửa hoặc handoff.';
      else {
        const plan = vetPlan(step.slices);
        if (typeof plan !== 'string') return { plan, steps: i + 1 };
        result = plan;
      }
    } else {
      const docsOnly = edited.size > 0 && [...edited].every((p) => DOC_ONLY.test(p));
      if (edited.size === 0) result = 'Từ chối finish: chưa sửa tệp nào.';
      else if (lastGood < lastEdit || lastGood < 0) result = 'Từ chối finish: chưa có lần chạy kiểm thử (hoặc git diff --check cho tài liệu) đạt sau lần sửa cuối.';
      else if (!tested && !docsOnly) result = 'Từ chối finish: mã đã đổi nên cần kiểm thử thật (vitest/jest/go test/dotnet test), lần chạy đạt gần nhất không phải kiểm thử.';
      else {
        const ch = await d.runner.changes(d.jobId);
        const outOfScope = (path: string, deleted: boolean | undefined): boolean => !lockfile(path) && (deleted === true || !editableFull(path, risky) || !edited.has(path));
        const bad = ch.files.filter((f) => outOfScope(f.path, f.deleted)).map((f) => f.path);
        // RT-1626: each mount's changes, judged by their workspace path; any change in a read-only mount is out of scope.
        const mounts = await repoChanges(d.runner, d.jobId, repos);
        for (const m of mounts) {
          for (const f of m.files) {
            const path = mountedPath(m.dir, f.path);
            if ((m.readOnly && !lockfile(f.path)) || outOfScope(path, f.deleted)) bad.push(path);
          }
        }
        if (bad.length) throw new Handoff(`máy chạy báo thay đổi ngoài phạm vi: ${bad.join(', ').slice(0, 200)}`, true);
        const files = ch.files.filter((f) => !lockfile(f.path));
        const extra = mounts.filter((m) => !m.readOnly).map((m) => ({ ...m, files: m.files.filter((f) => !lockfile(f.path)) })).filter((m) => m.files.length > 0);
        if (files.length === 0 && extra.length === 0) throw new Handoff('không có thay đổi thật');
        const diff = [ch.diff, ...extra.map((m) => `# ${m.repo} (${mountedPath(m.dir, '')})\n${m.diff}`)].filter(Boolean).join('\n');
        const out: FullOutcome = {
          summary: step.summary || 'update', changed: files, diff, truncated: ch.truncated || extra.some((m) => m.truncated),
          testCmd, tested, steps: i + 1, checks: cleanChecks(step.checks), ...(extra.length ? { extra } : {}),
        };
        if (!d.risky) return out;
        // RT-1624: destructive SQL never reaches review or merge; then the independent review, with one fix round.
        const unsafe = unsafeSqlChanges([...files, ...extra.flatMap((m) => m.files.map((f) => ({ ...f, path: mountedPath(m.dir, f.path) })))]);
        if (unsafe) throw new Handoff(unsafe, true);
        reviews += 1;
        const verdict = await d.risky.review(out, reviews, findings);
        if (verdict.approve) return out;
        findings = verdict.text;
        if (reviews >= MAX_REVIEWS) throw new Handoff(`người duyệt độc lập chưa duyệt sau ${reviews} lượt (RT-1624): ${verdict.text.replace(/\s+/g, ' ').slice(0, 220)}`, true);
        result = `Từ chối finish: người duyệt độc lập (RT-1624) chưa duyệt. Đây là lượt sửa duy nhất: sửa đúng các điểm sau, chạy lại kiểm thử liên quan cho đạt, rồi finish để duyệt lại.\n${verdict.text}`;
      }
    }
    turns.push({ step, result });
    await d.checkpoint?.(snapshot(i + 1));
  }
  throw new Handoff(`hết ${d.steps} lượt mà chưa xong`);
}
