# ADR 0163: The hub's code workspace (code runner on Fly, opt-in class `code`)

- Status: accepted (2026-11-28, RT-1523). Builds on ADR 0160 (hub easy lane), RT-0860 (git relay), ADR 0143/0147
  (nested Code Mode withdrawn), ADR 0101 (kits in dl-vault).

## Context

The owner asked whether the hub AI has its own place to clone a repo and fix something. It did not: the Worker reads
repos through the GitHub API and writes through the git relay (`src/services/gitRelay.ts`), and there is no shell, no
checkout and no test run. Every code change, even a one-word docs fix, woke an iMac or cloud session.

## Decision

1. **Runner.** A Fly app `rt-code-runner` (`deploy/code-runner`: Node 22 bookworm-slim, git, mise; region sin,
   shared-cpu-1x 1 GB, one machine). It holds no job between calls of the hub and keeps nothing between jobs:
   - `auto_start_machines = true`, `min_machines_running = 0`; the process exits by itself 10 minutes after the last
     call with no job open, so Fly leaves the machine stopped (scale to zero). The next call boots it (about 2 s).
   - Job API (`server.mjs`, bearer `RUNNER_TOKEN` compared in constant time, `/health` open): `POST /jobs/:id`
     (body = the repo tarball), `GET tree`, `POST read`, `POST edit` (exact replacements), `POST run`, `GET changes`
     (files + diff), `DELETE`. One ephemeral workdir per job under `/work`, wiped at boot, reaped after 30 minutes.
   - Caps (`lib.mjs` `LIMITS`): 2 jobs at once (else 429), archive 100 MB, read 200 KB per file and 800 KB per call,
     command timeout 600 s (the process group is killed), output tail 64 KB, diff 60 KB, 400 changed files.
   - Commands run as uid 1000 with a fixed environment (`jobEnv`: PATH with mise shims, HOME, LANG, CI): the bearer
     and any Fly secret never reach them. Paths are checked against the realpath of the job dir. Output is redacted
     (tokens, URL credentials, `?token=`) before it is returned or logged.
2. **No GitHub token on the runner.** The Worker reads the default branch head (`relayArchive`), streams its tarball
   into `POST /jobs/:id`, takes the changed files back from `GET changes` and writes them with `relayPush` (one
   commit on a `cloud/*` branch) and `relayPullRequest`. The runner only ever sees the code.
3. **Class `code` of the easy lane** (`src/services/hubCode.ts`, cron step `hub_code` after the other jobs,
   pausable). Off unless `dispatch_tuning.hub_easy_classes` lists `code` (the default does not), the project is in
   `hub_code_projects` (default `["request-tracking"]`), `CODE_RUNNER_URL` and `CODE_RUNNER_TOKEN` are set and an AI
   key is there. Eligible: an approved, unclaimed `bug`/`change` request, not urgent or critical, not iMac-only, not
   on hold, whose latest pre-review reads `handling = code`, `tier = simple`, not owner-only. A request filed already approved
   (owner or AI session) gets no pre-review (it reads only submitted requests); for it the model router's reading
   (`model_router_triage`, RT-1526) stands in: `task_class = docs_config` and not risky. A pre-review always wins. One job per request and
   approval round (`hub_code_jobs`, migration 0144), one job per cron run. While the class is on, `hubEasyHold`
   keeps such a request from the watchers for `hub_easy_hold_minutes`.
4. **v1 is docs only.** The model (`hubCode` job kind, tier strong; `src/ai/codeAgent.ts`) sees the request, the
   tree and the files only as untrusted data. It may edit only files it read, under root or `docs/` Markdown/text,
   never `docs/adr`, agent rules (CLAUDE.md, AGENTS.md, SKILL.md, GEMINI.md), dot-directories or code. The check is
   chosen by the hub, not the model: `git diff --check`, with one repair round. Anything else is a hand-off: an
   internal note says why and the request goes to the sessions as before.
5. **The hub does not merge or deliver.** It opens the pull request, writes an internal comment (PR link, files,
   check result, calls, cost, the start of the diff), logs the work and releases the claim. A session of the project
   reviews, merges with a merge commit per the repo rules and delivers. Scoped tests with mise toolchains (pnpm, go,
   dotnet) are the next step once code edits are allowed; the image already carries mise.

## Options not taken

- **Cloudflare Containers / Sandbox SDK**: same idea next to the Worker, but a separate product line to operate and
  bill for one small job a day; the Fly machine is already how our other small services run.
- **AWS spot Auto Scaling group** (as the Kiro proxy since RT-1513): minutes to boot a fresh instance, a tunnel or a
  public endpoint to add, more parts to keep alive. Fly boots a stopped machine in seconds on the first request.
- **Nested Code Mode / cloud session per easy fix**: withdrawn (ADR 0143/0147) and costs a full session per word.

## Cost note

- Runner: shared-cpu-1x 1 GB in sin ≈ USD 0.008 per running hour. A job takes 1–3 minutes, then the machine idles 10
  minutes and stops: ≈ USD 0.002 per job. Stopped: only the root filesystem, ≈ USD 0.05–0.10 per month. Fly bandwidth
  for a tarball of a few MB is negligible.
- AI: two calls per job (plan ≤ 4 000 output tokens, edits ≤ 16 000), usually USD 0.03–0.15 on the strong tier,
  recorded under `ops` / `hubCode`; a job stops and hands off above USD 0.50 or 8 minutes.
- Against a session wake for the same docs fix (several dollars of tokens and a session slot), one job pays for itself.

## Operating

- Switch on: `set_dispatch_tuning` with `hub_easy_classes` including `code` (and `hub_easy_until` for a trial);
  off: drop `code`. The autonomy pause stops `hub_code`.
- Token: one 32-byte hex bearer, stored in the request-tracking kit (dl-vault) as `CODE_RUNNER_TOKEN`, set as Fly
  secret `RUNNER_TOKEN` of `rt-code-runner` and Worker secret `CODE_RUNNER_TOKEN`. Rotate: new value into the kit,
  `fly secrets set RUNNER_TOKEN=... -a rt-code-runner` (from stdin, never echoed), `wrangler secret put
  CODE_RUNNER_TOKEN`, in that order; jobs in between fail with 401 and hand off.
- Deploy the runner: `cd deploy/code-runner && fly deploy --remote-only --ha=false -a rt-code-runner`. Health:
  `GET https://rt-code-runner.fly.dev/health` (`ok`, version, open jobs). Logs: `fly logs -a rt-code-runner`
  (structured JSON, no secrets).
- Audit: `hub_code_jobs` (state running/done/handed_off/skipped/failed, reason, branch, PR, files, calls, cost).
