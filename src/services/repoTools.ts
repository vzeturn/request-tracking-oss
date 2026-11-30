import type { Env } from '../env';
import type { Fetcher } from './githubKnowledge';
import { CHANGE_KINDS, FILE_MAX, repoChanges, repoFile } from './repoRead';
import { TREE_MAX, repoSearch, repoTree } from './repoSearch';
/** Same shape as the MCP tool result (mcp/inspectEvidence McpResult), kept here so services never import mcp/. */
export interface McpResult { content: Array<Record<string, unknown>>; isError?: boolean }

/**
 * Repository tools of the read-only inspection console (RT-0458, ADR 0083): a file or directory of a project's GitHub
 * repository (`repo_file`) and its change history, merged PRs, commits, deployments and releases (`repo_changes`).
 * Read only, secret-looking paths and binary files refused, text redacted, every call written to inspect_reads
 * (request 0, the project and path/kind as detail). A GitHub or token failure is a tool error, never an empty list.
 * The assistants may call them when the project's tool policy lists them in read_tools (like every inspect tool).
 */

export const REPO_TOOLS = [
  {
    name: 'repo_file',
    description: `A text file (first ${FILE_MAX / 1000} KB, marked truncated) or a directory (entry names and types) of a project's GitHub repository, e.g. docs/adr/0070-x.md, CHANGELOG.md or "docs". Secret-looking paths (.env*, secrets/, deploy/secrets/, *.pem, *.key, *.p12, *.pfx, id_rsa*, .dev.vars) and binary files are refused; text is redacted. Read only, logged.`,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project', 'path'],
      properties: {
        project: { type: 'string', description: 'Project id, e.g. "shop-api".' },
        path: { type: 'string', description: 'Path from the repository root, no ".." and not absolute; "" lists the root.' },
        ref: { type: 'string', description: 'Optional branch, tag or commit; default is the default branch.' },
      },
    },
  },
  {
    name: 'repo_changes',
    description: 'Change and deployment history of a project\'s GitHub repository. kind "pulls": recent merged PRs (number, title, merged_at, author, url); "pull" (needs number): one PR with its description (capped, redacted), changed file names and merged state; "commits": recent commits (sha, date, first line), optionally only those touching `path` (e.g. CHANGELOG.md); "deployments": GitHub deployments (environment, created_at, sha, latest state); "releases": tag, name, created_at, draft/prerelease. limit 1-30 (default 10). Read only, logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project', 'kind'],
      properties: {
        project: { type: 'string', description: 'Project id, e.g. "shop-api".' },
        kind: { type: 'string', enum: [...CHANGE_KINDS] },
        number: { type: 'number', description: 'PR number, for kind "pull".' },
        path: { type: 'string', description: 'For kind "commits": only commits touching this path.' },
        limit: { type: 'number', description: 'How many entries, 1-30 (default 10).' },
      },
    },
  },
  {
    name: 'repo_tree',
    description: `Every path of a project's GitHub repository at a ref (directories end with "/"), or only those under \`path\`; at most ${TREE_MAX}, marked truncated. Secret-looking paths are left out. Use it to find where things live before repo_file. Read only, logged.`,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project'],
      properties: {
        project: { type: 'string', description: 'Project id, e.g. "shop-api".' },
        path: { type: 'string', description: 'Optional directory to list under, e.g. "src/services"; "" is the whole repository.' },
        ref: { type: 'string', description: 'Optional branch, tag or commit; default is the default branch.' },
      },
    },
  },
  {
    name: 'repo_search',
    description: 'GitHub code search inside a project\'s repository (default branch): the files whose text matches `query`, with the matching lines. GitHub syntax works (e.g. "applyDiscount language:ts", "path:src/services refund"), but never repo:/org:/user:. limit 1-30 (default 10). Read only, logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project', 'query'],
      properties: {
        project: { type: 'string', description: 'Project id, e.g. "shop-api".' },
        query: { type: 'string', description: 'What to search for, at most 200 characters.' },
        limit: { type: 'number', description: 'How many files, 1-30 (default 10).' },
      },
    },
  },
] as const;

const json = (value: unknown, isError = false): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

async function logRead(env: Env, tool: string, detail: string, found: boolean): Promise<void> {
  await env.DB.prepare('INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(0, tool, detail.slice(0, 300), 'inspect', new Date().toISOString()).run();
  console.log(JSON.stringify({ event: 'inspect_read', request: 0, tool, detail: detail.slice(0, 300), found }));
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

type Runner = (env: Env, args: Record<string, unknown>, fetcher: Fetcher) => Promise<{ ok: true; data: unknown } | { ok: false; code: string; message: string }>;
const RUNNERS: Record<string, Runner> = { repo_file: repoFile, repo_changes: repoChanges, repo_tree: repoTree, repo_search: repoSearch };

/** Runs one repository tool; undefined when `name` is not one of them. `fetcher` is injected by tests. */
export async function callRepoTool(env: Env, name: string, args: Record<string, unknown>, fetcher: Fetcher = fetch): Promise<McpResult | undefined> {
  const run = RUNNERS[name];
  if (!run) return undefined;
  const result = await run(env, args, fetcher);
  const detail = name === 'repo_file' || name === 'repo_tree' ? `${str(args.project)}:${str(args.path)}`
    : name === 'repo_search' ? `${str(args.project)}?${str(args.query)}`
    : `${str(args.project)}:${str(args.kind)}${args.number ? `#${String(args.number)}` : ''}${str(args.path) ? `:${str(args.path)}` : ''}`;
  await logRead(env, name, detail, result.ok);
  return result.ok ? json(result.data) : json({ code: result.code, message: result.message }, true);
}
