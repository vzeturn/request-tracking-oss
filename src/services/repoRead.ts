import type { Env } from '../env';
import { KEYRING_PROJECT } from './capabilityAutoSupply';
import { effectiveKit } from './cloudPass';
import { redact, type Fetcher } from './githubKnowledge';

/**
 * Read-only look into a project's GitHub repository for the hub's own AI assistants (RT-0458, ADR 0083): one file or
 * directory, and the change history (merged PRs, commits, deployments, releases). The repository is `projects.github`;
 * the token is the keyring kit's GH_TOKEN, exactly as the knowledge snapshot job reads it. Nothing is written to GitHub.
 * Failures come back as a coded error (never an empty list), and everything text is redacted.
 */

export const FILE_MAX = 60_000;
export const PR_BODY_MAX = 4_000;
const FILES_MAX = 100;
const DIR_MAX = 200;
const API = 'https://api.github.com';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

export interface RepoError { ok: false; code: string; message: string }
export type RepoResult<T> = { ok: true; data: T } | RepoError;
export const fail = (code: string, message: string): RepoError => ({ ok: false, code, message });

const SECRET_NAME = /(^\.env(\..*)?$|^\.dev\.vars$|^id_rsa|\.(pem|key|p12|pfx)$)/i;
const SECRET_DIR = new Set(['secrets']);

/** True for a path (or one directory entry) that looks like it holds a credential. */
export function isSecretPath(path: string): boolean {
  const parts = path.split('/').filter(Boolean);
  if (parts.some((part) => SECRET_NAME.test(part) || SECRET_DIR.has(part.toLowerCase()))) return true;
  return path.toLowerCase().replace(/^\/+/, '').startsWith('deploy/secrets');
}

/** The normalised repo path ('' = root), or an error text for an absolute, `..` or malformed path. */
export function cleanPath(raw: unknown): { path: string } | { error: string } {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) return { error: 'path must be relative to the repository root.' };
  if (text.includes('\\') || text.includes('\0')) return { error: 'path must use "/" and no control characters.' };
  const parts = text.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.includes('..')) return { error: 'path must not contain "..".' };
  return { path: parts.join('/') };
}

async function token(env: Env): Promise<string> {
  try {
    // The keyring kit with its shared layers (RT-1304): the GitHub token now lives in `_shared` (RT-1503).
    return (await effectiveKit(env, KEYRING_PROJECT)).GH_TOKEN ?? '';
  } catch (error) {
    console.error(JSON.stringify({ event: 'repo_read_kit_failed', error: String(error) }));
    return '';
  }
}

async function repoOf(env: Env, project: string): Promise<RepoResult<string>> {
  const row = await env.DB.prepare('SELECT github FROM projects WHERE id = ?').bind(project).first<{ github: string }>();
  if (!row) return fail('NOT_FOUND', `No project ${project}.`);
  const repo = String(row.github ?? '').trim();
  if (!REPO_RE.test(repo)) return fail('NO_REPO', `Project ${project} has no GitHub repository (owner/name) set.`);
  return { ok: true, data: repo };
}

export class Github {
  constructor(private repo: string, private tok: string, private fetcher: Fetcher, private tool: string) {}

  /** A path under the repository, e.g. `/contents/README.md`. */
  get<T>(path: string): Promise<RepoResult<T>> {
    return this.fetchJson<T>(`${API}/repos/${this.repo}${path}`);
  }

  /** GitHub code search, always scoped to this repository (RT-0859). */
  searchCode<T>(query: string, perPage: number): Promise<RepoResult<T>> {
    const q = `${query} repo:${this.repo}`;
    return this.fetchJson<T>(`${API}/search/code?q=${encodeURIComponent(q)}&per_page=${perPage}`, 'application/vnd.github.text-match+json');
  }

  private async fetchJson<T>(url: string, accept = 'application/vnd.github+json'): Promise<RepoResult<T>> {
    let res: Response;
    try {
      res = await this.fetcher(url, {
        headers: { Authorization: `Bearer ${this.tok}`, 'User-Agent': 'request-tracking-hub', Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' },
      });
    } catch (error) {
      console.error(JSON.stringify({ event: 'repo_read_failed', tool: this.tool, repo: this.repo, error: String(error) }));
      return fail('GITHUB_UNREACHABLE', 'GitHub could not be reached; try again shortly.');
    }
    if (!res.ok) {
      console.error(JSON.stringify({ event: 'repo_read_failed', tool: this.tool, repo: this.repo, status: res.status }));
      if (res.status === 404) return fail('NOT_FOUND', 'GitHub answered 404: the repository, path, ref or number does not exist, or the token cannot see it.');
      return fail('GITHUB_ERROR', `GitHub answered ${res.status}.`);
    }
    try {
      return { ok: true, data: await res.json() as T };
    } catch (error) {
      console.error(JSON.stringify({ event: 'repo_read_failed', tool: this.tool, repo: this.repo, error: String(error) }));
      return fail('GITHUB_ERROR', 'GitHub sent an answer that is not JSON.');
    }
  }
}

/** The repository of a project with the hub's GitHub token; coded error when the project, repo or token is missing. */
export async function openRepo(env: Env, project: string, tool: string, fetcher: Fetcher): Promise<RepoResult<Github>> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(project)) return fail('INVALID', 'project must be a project id, e.g. "shop-api".');
  const repo = await repoOf(env, project);
  if (!repo.ok) return repo;
  const tok = await token(env);
  if (!tok) {
    console.warn(JSON.stringify({ event: 'repo_read_no_token', tool, note: 'GH_TOKEN missing from the keyring kit' }));
    return fail('NO_TOKEN', 'No GitHub token is configured on the hub (GH_TOKEN in the keyring kit).');
  }
  return { ok: true, data: new Github(repo.data, tok, fetcher, tool) };
}

const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

interface Entry { name: string; path: string; type: string; size?: number }
interface FileBody { type: 'file'; size: number; encoding?: string; content?: string; path: string }

function decodeText(base64: string): string | null {
  const binary = atob(base64.replace(/\s/g, ''));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

export interface FileReading { kind: 'file'; path: string; size: number; truncated: boolean; content: string }
export interface DirReading { kind: 'directory'; path: string; entries: { name: string; type: string }[]; truncated: boolean }

export async function repoFile(env: Env, args: Record<string, unknown>, fetcher: Fetcher = fetch): Promise<RepoResult<FileReading | DirReading>> {
  const project = typeof args.project === 'string' ? args.project.trim() : '';
  const cleaned = cleanPath(args.path);
  if ('error' in cleaned) return fail('INVALID', cleaned.error);
  const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
  if (ref && (!REF_RE.test(ref) || ref.includes('..'))) return fail('INVALID', 'ref must be a branch, tag or commit name.');
  if (isSecretPath(cleaned.path)) return fail('REFUSED', 'That path looks like it holds a secret and is never read.');
  const gh = await openRepo(env, project, 'repo_file', fetcher);
  if (!gh.ok) return gh;
  const found = await gh.data.get<FileBody | Entry[]>(`/contents/${encodePath(cleaned.path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`);
  if (!found.ok) return found;
  const body = found.data;
  if (Array.isArray(body)) {
    const visible = body.filter((e) => !isSecretPath(e.name));
    const entries = visible.slice(0, DIR_MAX).map((e) => ({ name: redact(e.name), type: e.type }));
    return { ok: true, data: { kind: 'directory', path: cleaned.path, entries, truncated: visible.length > DIR_MAX } };
  }
  if (body.type !== 'file') return fail('UNSUPPORTED', `That path is a ${String((body as { type?: string }).type)}, not a text file.`);
  // A symlink in the repository may point at a secret: the path GitHub resolved must be the one asked for.
  if (body.path !== cleaned.path || isSecretPath(body.path)) return fail('REFUSED', 'That path resolves to a different or secret-looking path and is never read.');
  if (body.encoding !== 'base64' || typeof body.content !== 'string') {
    return fail('TOO_LARGE', `The file is ${body.size} bytes, too large for the contents API (1 MB).`);
  }
  const text = decodeText(body.content);
  if (text === null) return fail('BINARY', 'That file is binary, not text.');
  const clean = redact(text);
  const truncated = clean.length > FILE_MAX;
  return { ok: true, data: { kind: 'file', path: cleaned.path, size: body.size, truncated, content: truncated ? clean.slice(0, FILE_MAX) : clean } };
}

export const CHANGE_KINDS = ['pulls', 'pull', 'commits', 'deployments', 'releases'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

interface Pr {
  number: number; title: string; body?: string | null; merged_at?: string | null; merged?: boolean; state?: string;
  user?: { login?: string } | null; html_url?: string;
}
interface Commit { sha: string; commit: { message: string; author?: { date?: string } | null }; author?: { login?: string } | null }
interface Deployment { id: number; sha: string; ref: string; environment: string; created_at: string }
interface Status { state: string; created_at?: string }
interface Release { tag_name: string; name?: string | null; created_at: string; published_at?: string | null; draft: boolean; prerelease: boolean; target_commitish?: string; html_url?: string }

const firstLine = (text: string): string => redact(text.split('\n')[0] ?? '').slice(0, 300);
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
export const limitOf = (value: unknown): number => {
  const asked = Math.trunc(Number(value));
  return Number.isFinite(asked) && asked >= 1 ? Math.min(asked, 30) : 10;
};

const prRow = (pr: Pr) => ({ number: pr.number, title: redact(pr.title ?? ''), merged_at: pr.merged_at ?? null, author: pr.user?.login ?? null, url: pr.html_url ?? null });

export async function repoChanges(env: Env, args: Record<string, unknown>, fetcher: Fetcher = fetch): Promise<RepoResult<Record<string, unknown>>> {
  const project = typeof args.project === 'string' ? args.project.trim() : '';
  const kind = String(args.kind ?? '') as ChangeKind;
  if (!CHANGE_KINDS.includes(kind)) return fail('INVALID', `kind must be one of ${CHANGE_KINDS.join(', ')}.`);
  const limit = limitOf(args.limit);
  let number = 0;
  if (kind === 'pull') {
    number = Math.trunc(Number(args.number));
    if (!Number.isFinite(number) || number < 1) return fail('INVALID', 'number (the PR number) is required for kind "pull".');
  }
  let path = '';
  if (kind === 'commits' && args.path !== undefined && args.path !== '') {
    const cleaned = cleanPath(args.path);
    if ('error' in cleaned) return fail('INVALID', cleaned.error);
    if (isSecretPath(cleaned.path)) return fail('REFUSED', 'That path looks like it holds a secret and is never read.');
    path = cleaned.path;
  }
  const opened = await openRepo(env, project, 'repo_changes', fetcher);
  if (!opened.ok) return opened;
  const gh = opened.data;
  if (kind === 'pulls') {
    const prs = await gh.get<Pr[]>(`/pulls?state=closed&sort=updated&direction=desc&per_page=${Math.min(100, limit * 3)}`);
    if (!prs.ok) return prs;
    return { ok: true, data: { kind, pulls: prs.data.filter((pr) => pr.merged_at).slice(0, limit).map(prRow) } };
  }
  if (kind === 'pull') {
    const pr = await gh.get<Pr>(`/pulls/${number}`);
    if (!pr.ok) return pr;
    const files = await gh.get<{ filename: string }[]>(`/pulls/${number}/files?per_page=${FILES_MAX}`);
    if (!files.ok) return files;
    const { data } = pr;
    return {
      ok: true,
      data: { kind, ...prRow(data), merged: data.merged === true || Boolean(data.merged_at), state: data.state ?? null, body: clip(redact(data.body ?? ''), PR_BODY_MAX), files: files.data.map((f) => redact(f.filename)), files_truncated: files.data.length >= FILES_MAX },
    };
  }
  if (kind === 'commits') {
    const commits = await gh.get<Commit[]>(`/commits?per_page=${limit}${path ? `&path=${encodeURIComponent(path)}` : ''}`);
    if (!commits.ok) return commits;
    return {
      ok: true,
      data: { kind, path: path || null, commits: commits.data.map((c) => ({ sha: c.sha.slice(0, 12), date: c.commit.author?.date ?? null, author: c.author?.login ?? null, message: firstLine(c.commit.message) })) },
    };
  }
  if (kind === 'deployments') {
    const list = await gh.get<Deployment[]>(`/deployments?per_page=${limit}`);
    if (!list.ok) return list;
    const rows = [];
    for (const d of list.data) {
      const status = await gh.get<Status[]>(`/deployments/${d.id}/statuses?per_page=1`);
      if (!status.ok) return status;
      rows.push({ environment: d.environment, created_at: d.created_at, sha: d.sha.slice(0, 12), ref: redact(d.ref), state: status.data[0]?.state ?? 'unknown' });
    }
    return { ok: true, data: { kind, deployments: rows } };
  }
  const releases = await gh.get<Release[]>(`/releases?per_page=${limit}`);
  if (!releases.ok) return releases;
  return {
    ok: true,
    data: { kind, releases: releases.data.map((r) => ({ tag: r.tag_name, name: r.name === null || r.name === undefined ? null : redact(r.name), created_at: r.created_at, published_at: r.published_at ?? null, draft: r.draft, prerelease: r.prerelease, target: r.target_commitish ?? null, url: r.html_url ?? null })) },
  };
}
