# ADR 0025 — The watcher keeps the worker machine lean

Date: 2026-11-18 · Status: accepted (RT-0160)

## Context
Sessions start dev servers, log tails, test runners, headless browsers and build servers. When a session ends, these
are re-parented to launchd and run on for hours. Docker build cache, anonymous test volumes, Go and Xcode build caches
and merged worktrees pile up (measured on the iMac on 2026-11-18: 35 GB Docker build cache, 136 anonymous volumes,
29 GB Go cache, 16 GB Xcode DerivedData, 25 worktrees). The owner asked the watcher to check the machine often,
remove what has no value and keep it fast, without hung processes or idle resources.

## Decision
- **Every round** (`agent/machine.py`): one look at the process table. A developer tool on an allow-list
  (wrangler tail/dev, workerd, esbuild service, vitest, playwright, headless Chrome, next/vite servers, `log stream`,
  `fly logs`, `tail -f`, `sleep`, `caffeinate`, dotnet test/watch, MSBuild node reuse, VBCSCompiler, go test
  binaries, pnpm/npm exec, pre-push gates, sqlcmd) that is ours, orphaned (parent is launchd) and has used no more
  than 3 CPU seconds in 30 minutes is stopped (SIGTERM, then SIGKILL). A job whose session is alive still has its
  parent and is never touched; the watcher, Claude sessions (ADR 0005 / `stray.py`), the fly agent and language
  servers are excluded. Disk free, swap, memory pressure, load and any process above 8 GB are checked; strain is
  logged at most every 30 minutes.
- **Every 6 hours, or after 30 minutes when free disk is below 40 GB or memory pressure is at warning**
  (`agent/cleanup.py --deep`, niced child process, never blocks the round):
  - Docker: build cache older than 72 h, dangling images, anonymous unused volumes; stopped containers older than
    7 days removed when under 1 GB, larger ones only reported (they may hold a database); compose containers running
    over 12 h with no CPU use and no live session in their repository are **stopped**, not removed.
  - Go build cache files older than 7 days, Xcode DerivedData and npx installs older than 14 days, Claude scratch
    files older than 3 days, unavailable simulators; `pnpm store prune` weekly.
  - Worktrees: removed only when no session works there, untouched for a day, the branch is merged into
    master/main, nothing is modified or untracked, and every ignored file is rebuildable build output. A `.env` or
    any other ignored file keeps the worktree (secrets may exist nowhere else). The merged branch is deleted with
    `git branch -d`.
  - Agent leftovers at the top of `~/Projects` (`*.log`, `*-pr.md`, `*-report.md`...) older than a week go to the
    Trash, not deleted.
  - The watcher log is copied to `.1` and truncated above 20 MB.
- Every action is logged (`orphan_stopped`, `housekeeping_step`, `housekeeping_done` with disk free before/after).
  Tuning: `RT_WATCH_ORPHAN_AFTER`, `RT_WATCH_DEEP_EVERY`.

## Consequences
- Nothing that cannot be rebuilt is deleted without a human: big stopped containers and worktrees with unmerged or
  uncommitted work stay and are visible in the log.
- A dev stack someone wants running for days without a session is stopped after 12 idle hours; `docker compose up`
  brings it back.
