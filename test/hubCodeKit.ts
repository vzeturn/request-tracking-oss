import type { OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import type { CodeRunner, RunnerEdit } from '../src/services/codeRunner';
import { parseTuning } from '../src/services/dispatchTuning';
import type { CodeRelay } from '../src/services/hubCode';
import { easyTuning } from '../src/services/hubEasyRuns';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { loopEnv, raw } from './acceptKit';
import { FEATURE, OWNER, PARTNER, ctxOf } from './d1';

// Shared fakes of the hub code lane tests (RT-1523, RT-1584, RT-1621): the Fly runner, the git relay, model answers.

export const SHA = 'a'.repeat(40);
export const ON = { hub_easy_classes: ['grant', 'alert_quiet', 'accept_rerun', 'code'], hub_code_projects: ['pad-order'] };
export const FULL = { ...ON, hub_easy_classes: ['code_full'] };
export const tuningOf = (stored: Record<string, unknown>) => easyTuning(parseTuning(JSON.stringify(stored)), Date.now());
export const runnerEnv = (): Env => loopEnv({ CODE_RUNNER_URL: 'https://runner.test', CODE_RUNNER_TOKEN: 't'.repeat(48) });

/** A hand-written fake of the Fly runner: one in-memory checkout per job, exact edits, a scripted check. */
/** RT-1626: `mounts` = secondary repos the runner can mount (name -> files), at hub-repos/<name>/ like the real runner. */
export function fakeRunner(files: Record<string, string>, checks: number[] = [0], mounts: Record<string, Record<string, string>> = {}) {
  const log: string[] = [];
  const state = new Map<string, string>();
  const base = new Map<string, string>();
  let runs = 0;
  const runner: CodeRunner = {
    open: async (job) => { log.push(`open ${job}`); for (const [p, c] of Object.entries(files)) { state.set(p, c); base.set(p, c); } return { files: state.size }; },
    tree: async () => [...state.keys()],
    read: async (_job, paths) => paths.map((p) => ({ path: p, content: state.get(p) ?? null })),
    edit: async (_job, edits: RunnerEdit[]) => {
      const applied: string[] = [];
      const errors: Array<{ path: string; error: string }> = [];
      for (const e of edits) {
        const text = state.get(e.path);
        // A new file: empty old text on a path the checkout does not have (RT-1624: a new migration).
        if (e.old === '' && text === undefined) { state.set(e.path, e.new); applied.push(e.path); }
        else if (text === undefined || !text.includes(e.old)) errors.push({ path: e.path, error: 'old text not found' });
        else { state.set(e.path, text.replace(e.old, e.new)); applied.push(e.path); }
      }
      return { applied, errors };
    },
    run: async (_job, cmd) => { log.push(`run ${cmd}`); const exit = checks[Math.min(runs, checks.length - 1)]!; runs += 1; return { exit, timed_out: false, ms: 5, output: exit ? 'docs/guide.md:3: trailing whitespace.' : '' }; },
    changes: async (_job, repo) => {
      // Like the runner: the main checkout leaves hub-repos/ out; a mount's paths are relative to that repo.
      const prefix = repo ? `hub-repos/${repo}/` : '';
      const changed = [...state].filter(([p, c]) => base.get(p) !== c && (repo ? p.startsWith(prefix) : !p.startsWith('hub-repos/')))
        .map(([p, c]) => [p.slice(prefix.length), c] as const);
      return { files: changed.map(([p, c]) => ({ path: p, content_b64: btoa(c), mode: '100644' })), diff: changed.map(([p]) => `--- a/${p}`).join('\n'), truncated: false };
    },
    mount: async (job, name) => {
      log.push(`mount ${job} ${name}`);
      for (const [p, c] of Object.entries(mounts[name] ?? {})) { state.set(`hub-repos/${name}/${p}`, c); base.set(`hub-repos/${name}/${p}`, c); }
      return { files: Object.keys(mounts[name] ?? {}).length };
    },
    close: async (job) => { log.push(`close ${job}`); },
  };
  return { runner, log, state };
}

/** `shas`: the archive commit of a repo other than SHA (RT-1626: each repo of a workspace opens at its own commit). */
export function fakeRelay(shas: Record<string, string> = {}) {
  const pushes: Array<{ repo: string; branch: string; base_sha: string; message: string; files: Array<{ path: string }> }> = [];
  const prs: Array<{ repo: string; title: string; branch: string; body?: string }> = [];
  const merges: number[] = [];
  const relay: CodeRelay = {
    archive: async (_env, repo) => ({ sha: shas[repo] ?? SHA, branch: 'master', body: new ReadableStream<Uint8Array>() }),
    push: async (_env, input) => { pushes.push(input); return { commit: 'b'.repeat(40), branch: input.branch, files: input.files.length }; },
    pullRequest: async (_env, input) => { prs.push(input); return { number: 7, url: 'https://github.com/o/r/pull/7', existed: false }; },
    merge: async (_env, input) => { merges.push(input.number); return { merged: true, sha: 'c'.repeat(40) }; },
  };
  return { relay, pushes, prs, merges };
}

export const answer = (value: unknown): OpsResponse => ({ stop_reason: 'end_turn', usage: { input_tokens: 2000, output_tokens: 300 }, content: [{ type: 'text', text: JSON.stringify(value) }] });
/** A full-mode step with every field the schema requires. */
export const step = (v: Partial<Record<string, unknown>>) => answer({
  reason: 'x', paths: [], offset: 0, limit: 0, dir: '', glob: '', pattern: '', edits: [], cmd: '', slices: [], summary: '', checks: [],
  // A hand-back names what is missing (RT-1621, ADR 0173); a test of the refusal passes missing: ''.
  missing: v.action === 'handoff' ? 'docs/spec.md không có trong kho' : '', ...v,
});

/** An approved change of `project` (an Acme project, made when missing) the pre-review read as code work of `tier`; returns its id. */
export async function docsRequest(env: Env, tier = 'simple', project = 'pad-order'): Promise<number> {
  raw(env).prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES (?, ?, 'acme', '', '', 1, 60, '2026-11-01T00:00:00.000Z')").run(project, project);
  const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, project_id: project, type: 'change', title: 'Sửa lỗi chính tả trong hướng dẫn', description: 'Trong docs/guide.md có chữ "teh hub", phải là "the hub".' });
  raw(env).prepare("UPDATE projects SET github = 'o/r', active = 1 WHERE id = ?").run(project);
  raw(env).exec(`INSERT INTO triage (request_id, request_updated_at, state, tier, handling, created_at) VALUES (${created.id}, 'x', 'ok', '${tier}', 'code', '2026-11-28T00:00:00Z')`);
  await act(ctxOf(env, OWNER), created.id, 'approve', {});
  return created.id;
}

export const job = (env: Env, id: number) => raw(env).prepare('SELECT state, reason, branch, pr_url, files, calls FROM hub_code_jobs WHERE request_id = ? ORDER BY id DESC LIMIT 1').get(id) as
  { state: string; reason: string; branch: string; pr_url: string; files: string; calls: number } | undefined;
export const request = (env: Env, id: number) => raw(env).prepare('SELECT status, claimed_by FROM requests WHERE id = ?').get(id) as { status: string; claimed_by: string };
export const notes = (env: Env, id: number) => (raw(env).prepare('SELECT body FROM comments WHERE request_id = ? AND internal = 1').all(id) as Array<{ body: string }>).map((c) => c.body);
