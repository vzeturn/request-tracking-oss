import { AppError, forbidden, type Env } from '../env';
import { sessionKitOf } from './cloudPass';
import { RELAY_EXTRA_REPOS_KEY, extraRepoOf } from './extraRepos';

/**
 * Git relay for cloud sessions (RT-0860). Routines carry no attached repos, and the sandbox's git proxy refuses writes
 * (push, REST merge) to any repo the routine does not carry, while reads still work. So a session sends the files it
 * changed to the hub, and the hub writes them to GitHub through the REST git-data API with the GH_TOKEN of the kits:
 * one commit on a cloud/* branch, then the pull request and its merge. The token never leaves the hub.
 */

const API = 'https://api.github.com';
const GH_KEYRING_PROJECT = 'request-tracking';
const MAX_FILES = 400;
const MAX_BYTES = 25 * 1024 * 1024;
const BRANCH = /^cloud\/[a-z0-9._/-]{1,80}$/;
const SHA = /^[0-9a-f]{40}$/;

export interface RelayFile { path: string; content_b64?: string; deleted?: boolean; mode?: string }
export interface PushInput { repo: string; branch: string; base_sha: string; message: string; files: RelayFile[] }

/**
 * The project's kit with its shared scopes (RT-1304 moved GH_TOKEN to `_shared`; RT-1314), then the keyring kit's.
 * An unreadable kit is logged and the next source tried; none holding the token is NO_GH_TOKEN.
 */
async function tokenFor(env: Env, projectId: string): Promise<string> {
  for (const source of [projectId, GH_KEYRING_PROJECT]) {
    try {
      const token = (await sessionKitOf(env, source)).GH_TOKEN;
      if (token) return token;
    } catch (err) {
      console.warn(JSON.stringify({ event: 'git_relay_kit_unreadable', project_id: source, error: err instanceof Error ? err.message : String(err) }));
    }
  }
  throw new AppError(503, 'NO_GH_TOKEN', 'Neither the project kit, its shared scopes nor the keyring kit holds GH_TOKEN.');
}

/** Setting holding the secondary repos of a project (RT-1625; RT-1626 adds dir and read_only), see extraRepos.ts. */
export { RELAY_EXTRA_REPOS_KEY };

/**
 * Only repos of active projects, or secondary repos named in the settings; a session never writes anywhere else through
 * the hub. RT-1626: a secondary repo marked read_only is only read (archive), never written.
 */
async function checkRepo(env: Env, repo: string, write = true): Promise<string> {
  const row = await env.DB.prepare("SELECT id FROM projects WHERE active = 1 AND github = ? LIMIT 1").bind(repo)
    .first<{ id: string }>();
  if (row) return row.id;
  const extra = await extraRepoOf(env, repo);
  if (extra && write && extra.readOnly) throw forbidden(`${repo} is a read-only secondary repo (git_relay_extra_repos).`);
  if (extra) return extra.project;
  throw forbidden(`${repo} is not the repo of an active project.`);
}

async function gh<T>(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'rt-git-relay',
      'X-GitHub-Api-Version': '2022-11-28', ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  if (!res.ok) throw new AppError(res.status === 404 ? 404 : 502, 'GITHUB', `GitHub ${init.method ?? 'GET'} ${path.split('?')[0]}: ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

function validPath(path: string): boolean {
  return path.length > 0 && path.length <= 400 && !path.startsWith('/') && !path.split('/').some((p) => p === '' || p === '..' || p === '.git');
}

/** One commit with the given files on top of base_sha, written to the cloud/* branch (forced: the branch is the session's own). */
export async function relayPush(env: Env, input: PushInput): Promise<{ commit: string; branch: string; files: number }> {
  if (!BRANCH.test(input.branch)) throw new AppError(400, 'INVALID', 'branch must look like cloud/rt-0123.');
  if (!SHA.test(input.base_sha)) throw new AppError(400, 'INVALID', 'base_sha must be a full 40-char commit sha.');
  if (!Array.isArray(input.files) || input.files.length === 0 || input.files.length > MAX_FILES) {
    throw new AppError(400, 'INVALID', `files: 1..${MAX_FILES} entries.`);
  }
  const message = String(input.message ?? '').trim();
  if (!message) throw new AppError(400, 'INVALID', 'message is required.');
  let bytes = 0;
  for (const file of input.files) {
    if (!validPath(String(file.path ?? ''))) throw new AppError(400, 'INVALID', `bad path: ${String(file.path).slice(0, 100)}`);
    if (!file.deleted && typeof file.content_b64 !== 'string') throw new AppError(400, 'INVALID', `${file.path}: content_b64 or deleted.`);
    bytes += (file.content_b64?.length ?? 0) * 0.75;
  }
  if (bytes > MAX_BYTES) throw new AppError(413, 'TOO_LARGE', 'Changes over 25 MB; split the work.');
  const project = await checkRepo(env, input.repo);
  const token = await tokenFor(env, project);
  const base = await gh<{ tree: { sha: string } }>(token, `/repos/${input.repo}/git/commits/${input.base_sha}`);
  const tree = [];
  for (const file of input.files) {
    if (file.deleted) {
      tree.push({ path: file.path, mode: '100644', type: 'blob', sha: null });
      continue;
    }
    const blob = await gh<{ sha: string }>(token, `/repos/${input.repo}/git/blobs`, {
      method: 'POST', body: { content: file.content_b64, encoding: 'base64' },
    });
    const mode = file.mode === '100755' || file.mode === '120000' ? file.mode : '100644';
    tree.push({ path: file.path, mode, type: 'blob', sha: blob.sha });
  }
  const newTree = await gh<{ sha: string }>(token, `/repos/${input.repo}/git/trees`, {
    method: 'POST', body: { base_tree: base.tree.sha, tree },
  });
  const commit = await gh<{ sha: string }>(token, `/repos/${input.repo}/git/commits`, {
    method: 'POST', body: { message: message.slice(0, 5000), tree: newTree.sha, parents: [input.base_sha] },
  });
  const ref = `heads/${input.branch}`;
  try {
    await gh(token, `/repos/${input.repo}/git/refs/${ref}`, { method: 'PATCH', body: { sha: commit.sha, force: true } });
  } catch (error) {
    if (!(error instanceof AppError) || !/: 422 /.test(error.message)) throw error;
    await gh(token, `/repos/${input.repo}/git/refs`, { method: 'POST', body: { ref: `refs/${ref}`, sha: commit.sha } });
  }
  console.info(JSON.stringify({ event: 'git_relay_push', repo: input.repo, branch: input.branch, files: input.files.length }));
  return { commit: commit.sha, branch: input.branch, files: input.files.length };
}

/** The default branch's head of a project repo as a gzipped tarball, for the hub's code runner (RT-1523, ADR 0163). */
export interface RepoArchive { sha: string; branch: string; body: ReadableStream<Uint8Array> }

const BRANCH_NAME = /^[A-Za-z0-9._/-]{1,100}$/;

/**
 * Streams the repo at its default branch's head. The hub fetches it with the kit's token and passes the bytes on, so
 * the runner never holds a GitHub credential; sha is the base_sha of the later relayPush.
 */
export async function relayArchive(env: Env, repo: string): Promise<RepoArchive> {
  const project = await checkRepo(env, repo, false);
  const token = await tokenFor(env, project);
  const { default_branch: branch } = await gh<{ default_branch: string }>(token, `/repos/${repo}`);
  if (!BRANCH_NAME.test(branch)) throw new AppError(502, 'GITHUB', `${repo}: unexpected default branch name.`);
  const ref = await gh<{ object: { sha: string } }>(token, `/repos/${repo}/git/ref/heads/${branch}`);
  const sha = ref.object?.sha ?? '';
  if (!SHA.test(sha)) throw new AppError(502, 'GITHUB', `${repo}: no head sha for ${branch}.`);
  const res = await fetch(`${API}/repos/${repo}/tarball/${sha}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'rt-git-relay', 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'follow',
  });
  if (!res.ok || !res.body) throw new AppError(502, 'GITHUB', `GitHub tarball ${repo}: ${res.status}`);
  console.info(JSON.stringify({ event: 'git_relay_archive', repo, branch, sha }));
  return { sha, branch, body: res.body };
}

interface Pull { number: number; html_url: string; state: string; merged?: boolean }

/** Opens the pull request of a cloud/* branch, or returns the one already open. */
export async function relayPullRequest(
  env: Env, input: { repo: string; branch: string; title: string; body?: string; base?: string; draft?: boolean },
): Promise<{ number: number; url: string; existed: boolean }> {
  if (!BRANCH.test(input.branch)) throw new AppError(400, 'INVALID', 'branch must look like cloud/rt-0123.');
  const project = await checkRepo(env, input.repo);
  const token = await tokenFor(env, project);
  const owner = input.repo.split('/')[0];
  const open = await gh<Pull[]>(token, `/repos/${input.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${input.branch}`)}`);
  if (open[0]) return { number: open[0].number, url: open[0].html_url, existed: true };
  const base = input.base || (await gh<{ default_branch: string }>(token, `/repos/${input.repo}`)).default_branch;
  const pr = await gh<Pull>(token, `/repos/${input.repo}/pulls`, {
    method: 'POST',
    body: { title: String(input.title).slice(0, 250), body: String(input.body ?? '').slice(0, 60000), head: input.branch, base, draft: !!input.draft },
  });
  return { number: pr.number, url: pr.html_url, existed: false };
}

/** Marks a draft pull request of a cloud/* branch ready for review (GraphQL only: REST has no such endpoint). */
export async function relayReady(env: Env, input: { repo: string; number: number }): Promise<{ number: number; ready: boolean; was_draft: boolean }> {
  const project = await checkRepo(env, input.repo);
  const token = await tokenFor(env, project);
  const number = Number(input.number);
  const pr = await gh<Pull & { head: { ref: string }; draft: boolean; node_id: string }>(token, `/repos/${input.repo}/pulls/${number}`);
  if (!BRANCH.test(pr.head.ref)) throw forbidden('Only pull requests of cloud/* branches are marked ready through the relay.');
  if (!pr.draft) return { number, ready: true, was_draft: false };
  const res = await gh<{ data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft: boolean } } }; errors?: unknown[] }>(token, '/graphql', {
    method: 'POST',
    body: {
      query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }',
      variables: { id: pr.node_id },
    },
  });
  const draft = res.data?.markPullRequestReadyForReview?.pullRequest?.isDraft;
  if (res.errors?.length || draft !== false) {
    throw new AppError(502, 'GITHUB', `GitHub did not mark ${input.repo}#${number} ready: ${JSON.stringify(res.errors ?? res.data).slice(0, 300)}`);
  }
  console.info(JSON.stringify({ event: 'git_relay_ready', repo: input.repo, number }));
  return { number, ready: true, was_draft: true };
}

/** Merges a pull request of a cloud/* branch with a merge commit and deletes the branch. */
export async function relayMerge(env: Env, input: { repo: string; number: number }): Promise<{ merged: boolean; sha: string }> {
  const project = await checkRepo(env, input.repo);
  const token = await tokenFor(env, project);
  const pr = await gh<Pull & { head: { ref: string } }>(token, `/repos/${input.repo}/pulls/${Number(input.number)}`);
  if (!BRANCH.test(pr.head.ref)) throw forbidden('Only pull requests of cloud/* branches are merged through the relay.');
  const done = await gh<{ merged: boolean; sha: string }>(token, `/repos/${input.repo}/pulls/${Number(input.number)}/merge`, {
    method: 'PUT', body: { merge_method: 'merge' },
  });
  await gh(token, `/repos/${input.repo}/git/refs/heads/${pr.head.ref}`, { method: 'DELETE' }).catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'git_relay_branch_delete_failed', repo: input.repo, branch: pr.head.ref, error: String(error) }));
  });
  console.info(JSON.stringify({ event: 'git_relay_merge', repo: input.repo, number: input.number }));
  return { merged: done.merged, sha: done.sha };
}
