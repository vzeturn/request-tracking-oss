import type { Env } from '../env';
import type { LocalTool } from '../ai/opsAgentLoop';
import { REPO_TOOLS, callRepoTool } from './repoTools';
import type { McpResult } from './repoTools';
import type { Fetcher } from './githubKnowledge';

/**
 * The code of every project for the hub's ops agent under full access (RT-0859, ADR 0111): the inspection console's
 * repository reader (repo_tree, repo_search, repo_file, repo_changes; ADR 0083), run by the hub itself beside the project's console tools.
 * Read only: secret-looking paths and binary files are refused, text is redacted, each read is logged in inspect_reads.
 * Changing code stays with coding sessions: the agent answers needs_code and the hub dispatches one.
 */

/** Kept literal (a test keeps it equal to REPO_TOOLS): repoTools sits in an import cycle with the ops agent. */
export const REPO_TOOL_NAMES: readonly string[] = ['repo_file', 'repo_changes', 'repo_tree', 'repo_search'];

export const REPO_TOOLS_LINE = 'Đọc mã mọi dự án qua GitHub (project = mã dự án, chỉ đọc): repo_tree (cây thư mục), repo_search (tìm trong mã), repo_file (đọc tệp), repo_changes (PR, commit, deploy, release). Tìm nguyên nhân trong mã trước khi kết luận; cần sửa mã thì kết luận needs_code và nêu tệp, dòng liên quan.';

const textOf = (result: McpResult): string =>
  result.content.map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n');

export function repoLocalTools(env: Env, fetcher?: Fetcher): LocalTool[] {
  return REPO_TOOLS.map((tool) => ({
    tool: { name: tool.name, description: tool.description, inputSchema: { ...tool.inputSchema, required: [...tool.inputSchema.required] } },
    async run(args: Record<string, unknown>) {
      const result = await callRepoTool(env, tool.name, args, fetcher);
      if (!result) return { text: `REFUSED: ${tool.name} is not a repository tool.`, isError: true };
      return { text: textOf(result), isError: result.isError === true };
    },
  }));
}
