import type { Env } from '../env';
import type { CodeRunner, RunnerChanges, RunnerFile } from './codeRunner';
import { MOUNT_ROOT, projectExtraRepos } from './extraRepos';
import type { RepoArchive } from './gitRelay';
import { sleepMs, transient, type RetryOptions } from './hubCodeRetry';

/**
 * RT-1626: the multi-repo workspace of a hub code job. A request of a web project may need its web repo and its
 * C# backend repo: the main repo is the job's checkout, every secondary repo of the project (setting git_relay_extra_repos,
 * extraRepos.ts) is mounted by the runner at hub-repos/<dir>, and each repo with changes gets its own commit and pull
 * request. Archives are fetched again and the open retried when the transfer drops (Network connection lost, 52x),
 * and a final failure says why in the job's reason.
 */

export interface WorkspaceRepo { repo: string; dir: string; sha: string; readOnly: boolean }
/** The changes of one mounted repo: paths relative to that repo, as its commit needs them. */
export interface RepoChange extends WorkspaceRepo { files: RunnerFile[]; diff: string; truncated: boolean }

const LOST = /network connection lost|connection (reset|closed)|socket hang up|econnreset|fetch failed/i;
const CF_TIMEOUT = /: 524\b/;
const TOO_LARGE = /: 413\b|TOO_LARGE/;
const BUSY = /: 429 /;

/** The reason a job records when an archive could not be opened: the cause in plain words, then the error itself. */
export function archiveReason(repo: string, error: unknown, attempts: number): string {
  const text = error instanceof Error ? error.message : String(error);
  const why = CF_TIMEOUT.test(text) ? 'máy chạy mã quá 100 giây chưa trả lời khi nhận archive (Cloudflare 524): archive lớn hoặc máy đang khởi động'
    : LOST.test(text) ? 'kết nối bị ngắt giữa chừng khi truyền archive (Network connection lost), thường do archive lớn'
      : TOO_LARGE.test(text) ? 'archive vượt giới hạn dung lượng của máy chạy mã (ARCHIVE_MAX_MB)'
        : 'lỗi tạm thời khi tải hoặc giải nén archive';
  return `mở archive ${repo} không được sau ${attempts} lần: ${why} (${text.slice(0, 160)})`;
}

async function drop(archive: RepoArchive | null): Promise<void> {
  if (!archive) return;
  // A body the runner call already read is locked; nothing is left to release then.
  await archive.body.cancel().catch(() => undefined);
}

export interface OpenArchiveOptions extends RetryOptions {
  /** Called before a retry, e.g. to close a half-opened job; its failure is logged, never thrown. */
  reset?: () => Promise<void>;
}

/**
 * Fetches `repo`'s archive and hands its body to `open`; on a transient failure (hubCodeRetry.transient, 524 included)
 * both again, after 2 s and 6 s by default. A busy runner (429) is thrown as it is (the caller gives the round back); a
 * transient or too-large failure that stays ends in an Error whose message is archiveReason.
 */
export async function openArchive(
  repo: string, fetch: () => Promise<RepoArchive>, open: (body: RepoArchive['body']) => Promise<unknown>, opts: OpenArchiveOptions = {},
): Promise<RepoArchive> {
  const retries = opts.retries ?? 2;
  const base = opts.baseMs ?? 2_000;
  const sleep = opts.sleep ?? sleepMs;
  let landed: RepoArchive | null = null;
  for (let attempt = 0; ; attempt += 1) {
    let archive: RepoArchive | null = null;
    try {
      archive = await fetch();
      await open(archive.body);
      return archive;
    } catch (error) {
      await drop(archive);
      const text = String(error);
      if (BUSY.test(text)) throw error;
      // The try before landed though its answer was lost on the way: the repo is open with that archive.
      if (attempt > 0 && landed && /: 409 /.test(text) && /EXISTS/.test(text)) return landed;
      if (TOO_LARGE.test(text)) throw new Error(archiveReason(repo, error, attempt + 1));
      if (!transient(error)) throw error;
      if (attempt >= retries) throw new Error(archiveReason(repo, error, attempt + 1));
      landed = archive;
      const wait = base * 3 ** attempt;
      console.warn(JSON.stringify({ event: 'hub_code_archive_retry', repo, attempt: attempt + 1, wait_ms: wait, error: text.slice(0, 200) }));
      if (opts.reset) {
        await opts.reset().catch((e: unknown) => console.warn(JSON.stringify({ event: 'hub_code_archive_reset_failed', repo, error: String(e).slice(0, 200) })));
      }
      await sleep(wait);
    }
  }
}

export interface WorkspaceDeps {
  env: Env; runner: CodeRunner; archive(env: Env, repo: string): Promise<RepoArchive>;
  jobId: string; repo: string; projectId: string; retry?: RetryOptions;
  /** Mount the project's secondary repos (full jobs); the docs job (v1) works on the main repo only. */
  withExtras: boolean;
  /** Called once the main checkout is open, before any mount, so a failed mount still closes the job. */
  onOpened(): void;
}

/** Opens the main checkout, then mounts each secondary repo of the project; returns the main sha and the mounts. */
export async function openWorkspace(d: WorkspaceDeps): Promise<{ sha: string; repos: WorkspaceRepo[]; skipped: string[] }> {
  const main = await openArchive(d.repo, () => d.archive(d.env, d.repo), (body) => d.runner.open(d.jobId, body), {
    ...d.retry, reset: async () => { await d.runner.close(d.jobId); },
  });
  d.onOpened();
  if (!d.withExtras) return { sha: main.sha, repos: [], skipped: [] };
  const extras = await projectExtraRepos(d.env, d.projectId, d.repo);
  if (extras.length === 0) return { sha: main.sha, repos: [], skipped: [] };
  if (!d.runner.mount) throw new Error('máy chạy mã chưa hỗ trợ repo phụ (cần rt-code-runner 1.4.0, RT-1626)');
  const repos: WorkspaceRepo[] = [];
  const skipped: string[] = [];
  for (const extra of extras) {
    try {
      const archive = await openArchive(extra.repo, () => d.archive(d.env, extra.repo), (body) => d.runner.mount!(d.jobId, extra.dir, body), d.retry);
      repos.push({ repo: extra.repo, dir: extra.dir, sha: archive.sha, readOnly: extra.readOnly });
    } catch (error) {
      // RT-1626: a secondary repo that cannot be opened (too large, transfer dropped) must not fail the whole job: work on what opened and tell the model.
      console.warn(JSON.stringify({ event: 'hub_code_extra_skipped', job: d.jobId, repo: extra.repo, error: String(error).slice(0, 300) }));
      skipped.push(extra.repo);
    }
  }
  console.info(JSON.stringify({ event: 'hub_code_workspace', job: d.jobId, repo: d.repo, extras: repos.map((r) => r.repo), skipped }));
  return { sha: main.sha, repos, skipped };
}

/** A workspace path of a mounted repo's file. */
export const mountedPath = (dir: string, path: string): string => `${MOUNT_ROOT}/${dir}/${path}`;

/** True when `path` lies in a read-only mount (the model may read it, never edit it). */
export const readOnlyPath = (path: string, repos: readonly WorkspaceRepo[]): boolean =>
  repos.some((r) => r.readOnly && path.startsWith(`${MOUNT_ROOT}/${r.dir}/`));

/** The text the model sees about the workspace; '' for a single repo. */
export function workspaceNote(repos: readonly WorkspaceRepo[]): string {
  if (repos.length === 0) return '';
  return [
    'Workspace nhiều repo (RT-1626): repo chính ở gốc cây tệp; repo phụ nằm dưới hub-repos/:',
    ...repos.map((r) => `- ${MOUNT_ROOT}/${r.dir}/ là repo ${r.repo}${r.readOnly ? ' (chỉ đọc, không sửa)' : ' (sửa được; hub mở PR riêng cho repo này)'}`),
    'Đường dẫn của list/search/read/edit trong repo phụ có tiền tố hub-repos/<dir>/. Lệnh chạy từ gốc repo chính: gọi kiểm thử của repo phụ bằng đường dẫn, ví dụ "dotnet test hub-repos/<dir>/<Tên>.sln" hoặc "pnpm --dir hub-repos/<dir> test".',
  ].join('\n');
}

/** The changes of every mounted repo (the main checkout's own changes exclude hub-repos). */
export async function repoChanges(runner: CodeRunner, jobId: string, repos: readonly WorkspaceRepo[]): Promise<RepoChange[]> {
  const out: RepoChange[] = [];
  for (const repo of repos) {
    const ch: RunnerChanges = await runner.changes(jobId, repo.dir);
    out.push({ ...repo, files: ch.files, diff: ch.diff, truncated: ch.truncated });
  }
  return out;
}

/** The repos a saved loop carried (hub_code_loops.loop.repos), keeping only well-formed entries. */
export function parseRepos(value: unknown): WorkspaceRepo[] {
  if (!Array.isArray(value)) return [];
  return value.filter((r): r is WorkspaceRepo => !!r && typeof r === 'object'
    && typeof (r as WorkspaceRepo).repo === 'string' && typeof (r as WorkspaceRepo).dir === 'string' && typeof (r as WorkspaceRepo).sha === 'string')
    .map((r) => ({ repo: r.repo, dir: r.dir, sha: r.sha, readOnly: r.readOnly === true }));
}
