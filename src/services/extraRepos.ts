import type { Env } from '../env';
import { getSetting } from './settings';

/**
 * Secondary repositories of a project (RT-1625, RT-1626). Setting git_relay_extra_repos maps a GitHub repo to the
 * project that owns it: {"owner/repo": "project-id"} (RT-1625, writable) or {"owner/repo": {"project": "project-id",
 * "dir": "shop-backend", "read_only": true}} (RT-1626). The git relay lets a session write to a writable one with the
 * owning project's token; the hub's code runner mounts every one of the project's repos at hub-repos/<dir> beside the
 * main checkout, so a job of a web project's request can read and edit its backend repo and open one PR per repo.
 */
export const RELAY_EXTRA_REPOS_KEY = 'git_relay_extra_repos';
/** Where the runner mounts a secondary repo inside the job's checkout (deploy/code-runner/lib.mjs MOUNT_ROOT). */
export const MOUNT_ROOT = 'hub-repos';
/** At most this many secondary repos per project are mounted (archive time and runner disk). */
export const MAX_EXTRA_REPOS = 3;

export interface ExtraRepo { repo: string; project: string; dir: string; readOnly: boolean }

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const DIR = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/** The mount directory of a repo: the dir given, else its lowercased name; '' when neither is a safe directory name. */
export function mountDir(repo: string, dir?: unknown): string {
  const raw = typeof dir === 'string' && dir ? dir : repo.split('/')[1] ?? '';
  const clean = raw.toLowerCase();
  return DIR.test(clean) && clean !== '..' ? clean : '';
}

/** Every valid entry of the setting's value; an unreadable value or a bad entry is logged and left out, never trusted. */
export function parseExtraRepos(raw: string): ExtraRepo[] {
  if (!raw.trim()) return [];
  let map: unknown;
  try {
    map = JSON.parse(raw);
  } catch (err) {
    console.warn(JSON.stringify({ event: 'git_relay_extra_repos_unreadable', error: err instanceof Error ? err.message : String(err) }));
    return [];
  }
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    console.warn(JSON.stringify({ event: 'git_relay_extra_repos_unreadable', error: 'not a JSON object' }));
    return [];
  }
  const out: ExtraRepo[] = [];
  for (const [repo, value] of Object.entries(map as Record<string, unknown>)) {
    const entry = typeof value === 'string' ? { project: value } : (value && typeof value === 'object' ? value as Record<string, unknown> : {});
    const project = typeof entry.project === 'string' ? entry.project : '';
    const dir = mountDir(repo, entry.dir);
    if (!REPO.test(repo) || !project || !dir) {
      console.warn(JSON.stringify({ event: 'git_relay_extra_repo_invalid', repo: repo.slice(0, 120) }));
      continue;
    }
    out.push({ repo, project, dir, readOnly: entry.read_only === true });
  }
  return out;
}

export async function loadExtraRepos(env: Env): Promise<ExtraRepo[]> {
  return parseExtraRepos((await getSetting(env, RELAY_EXTRA_REPOS_KEY)) ?? '');
}

/** The entry of `repo`, or null. */
export async function extraRepoOf(env: Env, repo: string): Promise<ExtraRepo | null> {
  return (await loadExtraRepos(env)).find((e) => e.repo === repo) ?? null;
}

/**
 * The secondary repos the runner mounts for a job of `projectId`: in the setting's order, never the main repo itself,
 * one per mount directory, at most MAX_EXTRA_REPOS.
 */
export async function projectExtraRepos(env: Env, projectId: string, mainRepo: string): Promise<ExtraRepo[]> {
  const seen = new Set<string>();
  const out: ExtraRepo[] = [];
  for (const e of await loadExtraRepos(env)) {
    if (e.project !== projectId || e.repo === mainRepo || seen.has(e.dir)) continue;
    seen.add(e.dir);
    out.push(e);
    if (out.length >= MAX_EXTRA_REPOS) break;
  }
  return out;
}
