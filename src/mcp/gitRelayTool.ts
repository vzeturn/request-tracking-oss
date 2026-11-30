import { AppError, type Env } from '../env';
import { relayMerge, relayPullRequest, relayPush, relayReady, type RelayFile } from '../services/gitRelay';

/** `cloud_git` on the cloud pass (RT-0860): push, open and merge through the hub, since the sandbox proxy refuses git writes. */
export const GIT_TOOL = {
  name: 'cloud_git',
  description: 'Write to GitHub through the hub: the sandbox git proxy refuses push and REST writes to repos the routine does not ' +
    'carry (403). Use the helper lead.sh installs (`python3 ~/.rt-lead/rtgit.py push|pr|ready|merge`) instead of calling this by hand. ' +
    'action "push": one commit with files [{path, content_b64 | deleted:true, mode}] on top of base_sha (a commit on GitHub) to ' +
    'branch cloud/<...> (forced). action "pr": open (or return) the pull request of branch. action "ready": mark the draft pull request number ready for review (cloud/* branches only). action "merge": merge pull request number ' +
    '(merge commit) and delete its branch. repo must be an active project\'s repo (owner/name).',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['action', 'repo'],
    properties: {
      action: { type: 'string', enum: ['push', 'pr', 'ready', 'merge'] },
      repo: { type: 'string' }, branch: { type: 'string' }, base_sha: { type: 'string' }, message: { type: 'string' },
      files: { type: 'array', items: { type: 'object' } },
      title: { type: 'string' }, body: { type: 'string' }, base: { type: 'string' }, draft: { type: 'boolean' },
      number: { type: 'integer', minimum: 1 },
    },
  },
};

export async function callGitRelay(env: Env, args: Record<string, unknown>): Promise<unknown> {
  const repo = String(args.repo ?? '');
  const branch = String(args.branch ?? '');
  switch (args.action) {
    case 'push':
      return relayPush(env, {
        repo, branch, base_sha: String(args.base_sha ?? ''), message: String(args.message ?? ''),
        files: (Array.isArray(args.files) ? args.files : []) as RelayFile[],
      });
    case 'pr':
      return relayPullRequest(env, {
        repo, branch, title: String(args.title ?? ''), body: String(args.body ?? ''), base: String(args.base ?? ''), draft: args.draft === true,
      });
    case 'ready':
      return relayReady(env, { repo, number: Number(args.number) });
    case 'merge':
      return relayMerge(env, { repo, number: Number(args.number) });
    default:
      throw new AppError(400, 'INVALID', 'action must be push, pr, ready or merge.');
  }
}
