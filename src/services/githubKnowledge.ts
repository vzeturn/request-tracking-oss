import type { Env } from '../env';
import { KEYRING_PROJECT } from './capabilityAutoSupply';
import { effectiveKit } from './cloudPass';
import { getSetting, setSetting } from './settings';

/**
 * The hub builds each project's repository snapshot itself from GitHub (RT-0485), so project knowledge stays current
 * when the iMac is off. Same sections, limits and redaction as the watcher's `agent/knowledge.py`.
 */

const SNAPSHOT_MAX = 28_000;
const PER_RUN = 8;
const API = 'https://api.github.com';
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'bin', 'obj', 'dist', 'build', '.venv', 'venv', '__pycache__', '.next', '.turbo', '.wrangler',
  'coverage', 'vendor', 'packages', '.idea', '.vscode', 'deploy', 'secrets', '.dart_tool', 'Pods',
]);
const SECRET = new RegExp(
  '(sk-[a-z0-9_-]{16,}|(?:ghp|gho|ghs|ghu|ghr)_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|xox[abp]-[a-z0-9-]+|AKIA[0-9A-Z]{16}|eyJ[a-zA-Z0-9_-]{20,}\\.[a-zA-Z0-9_-]+'
  + '|-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|(?:password|passwd|pwd|secret|token|api[_-]?key)\\s*[=:]\\s*\\S+)', 'gi',
);
const HOME_PATH = /\/Users\/[^/\s]+/g;

export const redact = (text: string): string => text.replace(SECRET, '[redacted]').replace(HOME_PATH, '~');

export type Fetcher = typeof fetch;

const clip = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, limit)}\n…`);

interface TreeEntry { path: string; type: string }

/** Top two levels, like the watcher: level-1 files, directories, and a file count for level-2 directories. */
export function treeLines(entries: TreeEntry[], limit = 160): string[] {
  const visible = (name: string): boolean => !name.startsWith('.') && !SKIP_DIRS.has(name);
  const blobs = entries.filter((e) => e.type === 'blob').map((e) => e.path);
  const dirs = new Set<string>();
  for (const path of blobs) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
  }
  for (const e of entries) if (e.type === 'tree') dirs.add(e.path);
  const lines: string[] = [];
  const children = (prefix: string): { name: string; dir: boolean }[] => {
    const seen = new Map<string, boolean>();
    const depth = prefix ? prefix.split('/').length - 1 : 0;
    for (const d of dirs) if (d.split('/').length === depth + 1 && d.startsWith(prefix)) seen.set(d.slice(prefix.length), true);
    if (depth === 0) for (const b of blobs) if (!b.includes('/')) seen.set(b, false);
    return [...seen].map(([name, dir]) => ({ name, dir })).filter((c) => visible(c.name)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  };
  const walk = (prefix: string, level: number): void => {
    for (const child of children(prefix)) {
      if (lines.length >= limit) return;
      if (child.dir) {
        const path = `${prefix}${child.name}`;
        const count = level === 2 ? blobs.filter((b) => b.startsWith(`${path}/`)).length : null;
        lines.push(`${'  '.repeat(level - 1)}${child.name}/${count === null ? '' : ` (${count} files)`}`);
        if (level < 2) walk(`${path}/`, level + 1);
      } else if (level === 1) lines.push(child.name);
    }
  };
  walk('', 1);
  return lines;
}

/** ADR titles from the file names (no per-file fetch): the last 60 of the first ADR folder that has any. */
export function adrLines(entries: TreeEntry[]): string[] {
  for (const folder of ['docs/adr', 'docs/adrs', 'adr', 'docs/decisions']) {
    const names = entries
      .filter((e) => e.type === 'blob' && e.path.startsWith(`${folder}/`) && !e.path.slice(folder.length + 1).includes('/') && e.path.endsWith('.md'))
      .map((e) => e.path.slice(folder.length + 1, -3)).sort();
    if (names.length) return names.slice(-60).map((n) => `- ${n.replace(/[-_]+/g, ' ').trim()}`);
  }
  return [];
}

interface Api {
  json<T>(path: string): Promise<T>;
  /** Raw file text, '' when the file does not exist. */
  raw(path: string, sha: string): Promise<string>;
}

function apiOf(repo: string, token: string, fetcher: Fetcher): Api {
  const headers = (accept: string): Record<string, string> => ({
    Authorization: `Bearer ${token}`, 'User-Agent': 'request-tracking-hub', Accept: accept, 'X-GitHub-Api-Version': '2022-11-28',
  });
  return {
    async json<T>(path: string): Promise<T> {
      const res = await fetcher(`${API}/repos/${repo}${path}`, { headers: headers('application/vnd.github+json') });
      if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}`);
      return await res.json() as T;
    },
    async raw(path: string, sha: string): Promise<string> {
      const res = await fetcher(`${API}/repos/${repo}/contents/${path}?ref=${sha}`, { headers: headers('application/vnd.github.raw') });
      if (res.status === 404) return '';
      if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}`);
      return await res.text();
    },
  };
}

async function firstFile(api: Api, sha: string, names: string[], present: Set<string>): Promise<string> {
  for (const name of names) {
    if (!present.has(name)) continue;
    const text = await api.raw(name, sha);
    if (text) return text;
  }
  return '';
}

/** (sha, snapshot) of one repository; null when its HEAD is the one already stored. */
export async function buildSnapshot(repo: string, token: string, stored: string, now: number, fetcher: Fetcher): Promise<{ sha: string; text: string } | null> {
  const api = apiOf(repo, token, fetcher);
  const { default_branch: branch } = await api.json<{ default_branch: string }>('');
  const { sha } = await api.json<{ sha: string }>(`/commits/${encodeURIComponent(branch)}`);
  if (sha === stored) return null;
  const tree = (await api.json<{ tree: TreeEntry[] }>(`/git/trees/${sha}?recursive=1`)).tree ?? [];
  const present = new Set(tree.filter((e) => e.type === 'blob').map((e) => e.path));
  const commits = await api.json<{ commit: { message: string; author: { date: string } } }[]>(`/commits?sha=${sha}&per_page=40`);
  const parts = [`Commit ${sha.slice(0, 12)} (${branch}), ${new Date(now).toISOString().slice(0, 10)}`];
  const claude = await firstFile(api, sha, ['CLAUDE.md', '.claude/CLAUDE.md'], present);
  if (claude) parts.push('', '## Ghi chú dự án (CLAUDE.md)', clip(claude, 8000));
  const readme = await firstFile(api, sha, ['README.md', 'readme.md', 'README'], present);
  if (readme) parts.push('', '## README', clip(readme, 3500));
  const changelog = await firstFile(api, sha, ['CHANGELOG.md', 'docs/CHANGELOG.md'], present);
  if (changelog) parts.push('', '## CHANGELOG (mới nhất)', clip(changelog, 4000));
  const adrs = adrLines(tree);
  if (adrs.length) parts.push('', '## Quyết định kiến trúc (ADR)', ...adrs);
  parts.push('', '## Cấu trúc thư mục', ...treeLines(tree));
  const history = commits.map((c) => `${c.commit.author.date.slice(0, 10)} ${c.commit.message.split('\n')[0]}`).join('\n');
  parts.push('', '## Lịch sử gần đây', history);
  const text = redact(parts.join('\n'));
  return { sha, text: text.length <= SNAPSHOT_MAX ? text : `${text.slice(0, SNAPSHOT_MAX)}\n…` };
}

/** Hourly: refreshes the snapshots of the projects whose default branch moved, oldest first, a few per run. */
export async function runGithubKnowledge(env: Env, now: number, fetcher: Fetcher = fetch): Promise<{ ran: boolean; updated: number }> {
  const at = new Date(now).toISOString();
  const slot = at.slice(0, 13);
  if (await getSetting(env, 'github_knowledge_slot') === slot) return { ran: false, updated: 0 };
  let token = '';
  try {
    token = (await effectiveKit(env, KEYRING_PROJECT)).GH_TOKEN ?? ''; // shared layers too (RT-1304)
  } catch (error) {
    console.error(JSON.stringify({ event: 'github_knowledge_kit_failed', error: String(error) }));
  }
  if (!token) {
    console.warn(JSON.stringify({ event: 'github_knowledge_no_token', note: 'GH_TOKEN missing from the keyring kit' }));
    return { ran: false, updated: 0 };
  }
  await setSetting(env, 'github_knowledge_slot', slot, at);
  // Round-robin by project id from a stored cursor, so a repository that keeps failing (bad name, no access) cannot hold
  // the front of the queue and starve the rest (RT-0485 review).
  const { results: all } = await env.DB.prepare(
    `SELECT p.id, p.github, COALESCE(k.commit_sha, '') AS commit_sha FROM projects p
     LEFT JOIN project_knowledge k ON k.project_id = p.id
     WHERE p.active = 1 AND TRIM(p.github) <> '' ORDER BY p.id`,
  ).all<{ id: string; github: string; commit_sha: string }>();
  const cursor = await getSetting(env, 'github_knowledge_cursor');
  const start = all.findIndex((p) => p.id > cursor);
  const rotated = start < 0 ? all : [...all.slice(start), ...all.slice(0, start)];
  const results = rotated.slice(0, PER_RUN);
  if (results.length) await setSetting(env, 'github_knowledge_cursor', results[results.length - 1]!.id, at);
  let updated = 0;
  for (const project of results) {
    try {
      const built = await buildSnapshot(project.github.trim(), token, project.commit_sha, now, fetcher);
      if (!built) continue; // unchanged: snapshot_updated_at keeps meaning "when this snapshot was taken"

      await env.DB.prepare(
        `INSERT INTO project_knowledge (project_id, snapshot, commit_sha, snapshot_updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET snapshot = excluded.snapshot, commit_sha = excluded.commit_sha,
           snapshot_updated_at = excluded.snapshot_updated_at`,
      ).bind(project.id, built.text, built.sha.slice(0, 64), at).run();
      updated += 1;
      console.info(JSON.stringify({ event: 'github_knowledge', project: project.id, sha: built.sha }));
    } catch (error) {
      console.error(JSON.stringify({ event: 'github_knowledge_failed', project: project.id, error: String(error) }));
    }
  }
  return { ran: true, updated };
}
