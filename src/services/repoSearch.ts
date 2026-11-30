import type { Env } from '../env';
import { redact, type Fetcher } from './githubKnowledge';
import { REF_RE, clip, cleanPath, fail, isSecretPath, limitOf, openRepo, type RepoResult } from './repoRead';

/**
 * Finding code in a project's GitHub repository (RT-0859): `repo_tree` lists every path of the repository (or of one
 * directory) at a ref, `repo_search` runs GitHub code search scoped to the repository and returns paths with the
 * matching lines. With repo_file they give the hub's AI a full read of the code of every project. Read only; secret-
 * looking paths are left out; text is redacted.
 */

export const TREE_MAX = 2_000;
const FRAGMENT_MAX = 400;

interface TreeEntry { path: string; type: string; size?: number }
interface TreeBody { tree: TreeEntry[]; truncated: boolean }
interface SearchItem { path: string; html_url?: string; text_matches?: { fragment?: string }[] }
interface SearchBody { total_count: number; incomplete_results?: boolean; items: SearchItem[] }

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export async function repoTree(env: Env, args: Record<string, unknown>, fetcher: Fetcher = fetch): Promise<RepoResult<Record<string, unknown>>> {
  const cleaned = cleanPath(args.path);
  if ('error' in cleaned) return fail('INVALID', cleaned.error);
  const ref = str(args.ref) || 'HEAD';
  if (!REF_RE.test(ref) || ref.includes('..')) return fail('INVALID', 'ref must be a branch, tag or commit name.');
  const opened = await openRepo(env, str(args.project), 'repo_tree', fetcher);
  if (!opened.ok) return opened;
  const tree = await opened.data.get<TreeBody>(`/git/trees/${encodeURIComponent(ref)}?recursive=1`);
  if (!tree.ok) return tree;
  const prefix = cleaned.path ? `${cleaned.path}/` : '';
  const visible = tree.data.tree
    .filter((e) => (e.type === 'blob' || e.type === 'tree') && (!prefix || e.path.startsWith(prefix)) && !isSecretPath(e.path));
  const paths = visible.slice(0, TREE_MAX).map((e) => (e.type === 'tree' ? `${redact(e.path)}/` : redact(e.path)));
  return { ok: true, data: { ref, path: cleaned.path, count: visible.length, paths, truncated: tree.data.truncated || visible.length > TREE_MAX } };
}

export async function repoSearch(env: Env, args: Record<string, unknown>, fetcher: Fetcher = fetch): Promise<RepoResult<Record<string, unknown>>> {
  const query = str(args.query);
  if (!query || query.length > 200) return fail('INVALID', 'query is required, at most 200 characters.');
  // The scope is always this repository: a qualifier that would widen or move it is refused.
  if (/\b(repo|org|user):/i.test(query)) return fail('INVALID', 'query must not carry repo:, org: or user: qualifiers; the project sets the repository.');
  const opened = await openRepo(env, str(args.project), 'repo_search', fetcher);
  if (!opened.ok) return opened;
  const found = await opened.data.searchCode<SearchBody>(query, limitOf(args.limit));
  if (!found.ok) return found;
  const items = found.data.items.filter((i) => !isSecretPath(i.path)).map((i) => ({
    path: redact(i.path),
    matches: (i.text_matches ?? []).map((m) => clip(redact(m.fragment ?? ''), FRAGMENT_MAX)).filter(Boolean),
  }));
  return { ok: true, data: { query, total: found.data.total_count, incomplete: found.data.incomplete_results === true, items } };
}
