# ADR 0165: Hub full code mode (class `code_full`)

- Status: accepted (2026-11-29, RT-1584). Extends ADR 0163 (hub code workspace) on the owner's word: the hub's code lane gets the
  same working ability as a cloud session, except deploy and deliver.

## Decision

1. **Class `code_full`** of `hub_easy_classes` (default off; `code` stays the docs-only v1). Eligible: approved bug, change or
   feature, not urgent or critical, pre-review `handling=code` and tier simple or medium, or (no pre-review) the model router
   read `docs_config|ui|bugfix|feature` and not risky. Money, auth, data migration and infra are risky, so they stay with sessions.
2. **Loop** (`src/ai/codeLoop.ts`, `src/services/hubCodeFull.ts`): up to 16 steps, each one structured action: read, search
   (`git grep`), edit (exact search/replace, or create a new file with empty `old`), run, finish or handoff. The hub vets every
   step; the model never has a shell of its own. Budget: 13 minutes and 2 USD per job, then handoff.
3. **Hub-side policy.** Edits are refused under dot-directories, `migrations/`, `deploy/`, `secrets`, CI, agent rules, `.sql`,
   key files and lockfiles (lockfile changes from an install are dropped, never pushed). Commands must start with a toolchain
   word (pnpm, npm, node, go, dotnet, mise, git read-only, rg...) and may not use curl/wget/ssh/sudo/env, git push/remote/config,
   `$(`, backticks or parent paths. The runner has no secrets and no GitHub token (ADR 0163).
4. **Test gate.** `finish` is refused until a run passed after the last edit. Code edits need a real test command (vitest, jest,
   go/dotnet/cargo/npm/pnpm test); docs-only edits may pass with `git diff --check`. Changes outside the edited set hand off.
5. **Merge.** Branch `cloud/rt-NNNN-hub`, one commit, one PR through the relay. When a real test passed, the hub merges the PR
   with a merge commit (`relayMerge`) unless runtime setting `hub_code_merge` is `off`. It never deploys and never delivers:
   a session deploys through the repo gate, checks the running product and delivers. The internal comment says so.
6. **Audit.** Same `hub_code_jobs` row per request and round; reason `PR n merged` when merged.

## Operating

- On: `set_dispatch_tuning hub_easy_classes ["grant","alert_quiet","accept_rerun","code_full"]`, `hub_code_projects [...]`,
  `hub_easy_until`. Stop merging: setting `hub_code_merge=off`. Off: drop the class.
- Cost: runner as ADR 0163; AI per job is typically 0.1-1 USD on the strong tier, hard-capped at 2 USD.

## RT-1621 slice 1 (2026-11-29): stronger loop, multi-round plans, runner toolchains

Supersedes the step and budget numbers of decision 2. Policy (3), the test gate (4), merge (5) and audit (6) are unchanged.

1. **Loop actions.** `list` (tree under a dir, file glob, a long listing summarised by sub-directory); `search` is ripgrep
   (`rg -n -i`, regex, glob, max 20 hits per file, 150 lines; `git grep -E` where rg is missing); `read` takes a line
   `offset`/`limit`. Turns older than the last 10 keep only the first 600 characters of their result.
2. **Re-ask and retry.** An answer without a readable step (end_turn with no JSON, cut off) is asked again once with a short
   nudge, then the job hands off. Transient errors of the model API or the runner (network lost, fetch failed, 502-504, 529,
   overloaded, timeouts) are retried twice with backoff (2 s, 6 s) and logged `hub_code_retry`; `open` is never retried.
3. **Per-job budget.** Setting `hub_code_budget` JSON `{steps, minutes, usd}`, default `{60, 45, 10}`, hard ceilings
   `{200, 120, 40}` since RT-1624 (was `{120, 90, 25}`) (floor 4 steps, 2 minutes, 0.1 USD; a bad value logs `hub_code_budget_invalid` and uses the default).
   Minutes and USD are summed over every cron tick a job spans (item 8), so the budget, not the cron wall, bounds a job.
   The hub-wide AI budget (`dailyBudget`) still gates every run.
4. **Jobs per run.** Setting `hub_code_jobs_per_run` (default 4, 1-8). The cron starts at most that many eligible requests
   side by side, and never more than the runner's `/health` reports free (`max_jobs - jobs`); an unreachable runner counts
   as free (it boots on the first call, and a busy runner still answers 429 to `open`).
5. **Multi-round plans.** Early in a job the model may answer `plan`: 2-20 ordered slices of {goal, files, test}. Refused
   after an edit or inside a slice job. The plan is stored in `hub_code_plans` (migration `0147`, additive) keyed by
   request and approval round, with an internal comment and a work log. Each later cron run works the next slice as its own
   job (`hub_code_jobs.round_key = <round>/s<n>/a<attempt>`), branch `cloud/rt-NNNN-hub-sK`, subject tag `(RT-NNNN k/N)`,
   its own PR and merge. A failed slice is tried once more in a later run; a second failure, a policy handoff (the model's
   handoff, changes outside scope) or a slice PR that was not merged stops the plan and hands the request to a session.
   While a plan is active the request stays held for the hub whatever its age.
6. **Merge hook for slice 2.** After every merge the hub logs `hub_code_merged` and calls `HubCodeDeps.onMerged(env,
   HubCodeMerged)` when wired: `{requestId, code, projectId, repo, branch, prNumber, prUrl, mergeSha, slice: {index (0-based),
   total} | null, final}`; `final` is true for a whole job or the last slice. A failing hook is logged
   (`hub_code_on_merged_failed`) and never undoes the merge.
7. **Runner toolchains.** The image bakes node 22 + pnpm (corepack), go, dotnet 10 and templ (mise, `/opt/mise`) and
   ripgrep. Package caches (pnpm store, npm, Go modules/build, NuGet, corepack, mise) live under `/cache`, shared by the jobs
   of one boot (no volume). `MAX_JOBS` (fly.toml `[env]`, 8 since RT-1624, 1-8) sets jobs at once; the VM is `performance-4x`
   8 GB since RT-1624 (was `shared-cpu-2x` 4 GB). `fly deploy --build-only --remote-only` built the image
   (506 MB) and checked go 1.25.14, dotnet 10.0.404, templ v0.3.1118, pnpm 12.23.0 and ripgrep 13.0.0, also as the job user.
   RT-1621 review: `/opt/mise` and the global npm tools (wrangler, pnpm, flyctl) are root-owned and read-only to the job
   user (checked at build), so a job cannot plant a binary that a later job or a ship gate runs. Ship gates never use
   `/cache`; they get their own caches in the job dir (ADR 0168, 8). Code jobs still share `/cache`.
8. **Jobs across cron ticks.** The Worker's scheduled run has a wall of about 15 minutes (`CRON_WALL_MS` = 14). A full job
   stops taking steps when less than 90 s of its tick is left, saves its loop in `hub_code_loops` (migration `0147`, same
   additive migration: turns packed under 600k characters, well under a D1 row, files read and edited, test marks, step, active ms, calls, USD, the runner
   job id and base commit) and ends the tick `paused`; its `hub_code_jobs` row stays `running` and the hub's claim is
   extended. Each tick first closes lost loops (active untouched 20 min: the tick died; paused untouched 25 min: the runner
   may have reaped the workspace) as `failed` with the usual note and slice retry, then takes paused loops (atomic
   `paused -> active`, up to `hub_code_jobs_per_run`) and continues them from the saved step on the same runner job, then
   starts new jobs in the slots left. A resumed job whose request changed while it waited (no longer approved, held,
   waiting, requires the iMac, re-approved, claimed by someone else) is given back: runner job closed, loop and job row
   deleted, claim released. A tick with less than 3 minutes left starts nothing. A request with an open loop stays held for
   the hub (`hubCodeHold`).
9. **Runner keep-alive.** A runner job is reaped only when no call touched it for `KEEP_MINUTES` (fly.toml, default 30) or
   it is older than 6 hours, never while a command runs (`lib.mjs reapable`); the machine idles out only when no job is
   open (`shouldIdleExit`). A paused job is one the hub has not closed, so its workspace survives between ticks.
10. **Docs-only slices.** A slice whose changes are all `.md/.mdx/.txt` passes with `git diff --check` (the docs gate of
    decision 4) and merges like a tested slice, so a plan does not stop at a docs slice. A whole (non-slice) docs-only job
    still opens its PR unmerged.

## Risky lane (RT-1624, 2026-11-29)

Off unless `dispatch_tuning.hub_easy_classes` lists `code_risky` next to `code_full` (`riskyLaneOn`,
`src/services/hubCodeRisky.ts`). Nothing turns it on by default.

1. **What it takes.** Besides the work it takes in full mode, the lane takes requests the model router (RT-1526) read as
   `money`, `data_migration` or `integration`, flagged risky or not, and a `hard` pre-review that has such a reading.
   It never takes `security_auth`, `infra_ops` or `investigation` work, or a reading with an `auth:`, `prod_ops:` or
   `data_deletion:` hit. The rest of eligibility is unchanged: `owner_only`, urgent priority, critical severity, holds,
   iMac-only projects, the one-project-at-a-time rule and the budget ceilings. `hubCodeHold` uses the same reading.
   A job is a *risky job* (`risky_work`) when it was taken by that reading or by the hard tier. Other jobs run as before.
2. **Model and rules.** A risky job runs on `hubCode` (`top`). Its step prompt swaps the "hand off on money or
   migrations" line for `RISKY_RULES_VI`:
   - Money or migrations alone are not a reason to hand off. Handoff stays for auth and secrets, infra and deploy, CI,
     real money transactions, real customer data, and doubt.
   - Money code needs tests for rounding, totals, negative values and void/refund, with the repo's money type.
   - Migrations take the next unused number and are additive only, with `SET lock_timeout` and
     `CREATE INDEX CONCURRENTLY` on Postgres. The repo's migration check runs when there is one.
3. **Paths.** A risky job may edit the `migrations` directories and `*.sql` (`editableFull(path, true)`).
   `deploy/`, `secrets/`, `.github/`, dot-directories, `node_modules`, lockfiles, `.env`, keys and instruction
   files stay denied.
4. **Destructive-SQL guard.** At `finish`, every added or changed `.sql` file and every file under a migrations
   directory is checked by `unsafeSqlChanges` / `destructiveSql`, a pure function:
   - It refuses `DROP TABLE`, `DROP COLUMN` (also MySQL `ALTER TABLE x DROP c`), `DROP SCHEMA`/`DATABASE`,
     `TRUNCATE`, `DELETE` without `WHERE`, `ALTER ... TYPE` (Postgres, T-SQL `ALTER COLUMN c <type>`,
     MySQL `MODIFY`/`CHANGE`) and `RENAME` (also `sp_rename`).
   - Comments are stripped, except MySQL `/*! */`. Statements are split outside quotes. The text of string and
     `$tag$` bodies is scanned again, so `EXECUTE '...'` and `DO $$` blocks count. Strings are read both with and
     without backslash escapes.
   - A file the guard cannot read is refused.
   - A hit hands the job off with the reason in Vietnamese and pushes nothing. A destructive change belongs to a project
     session with a verified backup.
5. **Independent review.** After the guard, `askReview` (`src/ai/codeReview.ts`, job kind `hubCode.review`, tier
   `top`) makes a separate call with a fresh context and a reviewer prompt. It reads the request, its acceptance
   criteria, the changed files, the final diff (cut at 80k characters, never approved blind) and the test command.
   - It answers `{approve, summary, findings[{severity, path, issue}]}`. Approval counts only with no blocker or major
     finding.
   - On a rejection the findings go back to the coding loop as the result of `finish` for one fix round, and the
     re-review sees the earlier findings. A second rejection hands off with the findings (`MAX_REVIEWS` = 2), as does
     an unreadable answer.
   - Every verdict is an internal comment. The approval is in the PR body and in the job's reason
     (`PR n merged; review approved r1`).
   - Usage is recorded like other calls (`recordUsage` `ops`, logged as `hubCode.review`) and counts against the
     job budget.
   - The lane flag, the review count and the last findings are saved with the loop across cron ticks. A risky loop
     resumed after the lane was switched off hands off.
6. **Unchanged.** The repo tests run in the runner. Budget ceilings, holds and the ship lane apply as before. The ship lane
   (ADR 0168) still refuses risky work, so a merged risky change is deployed by a project session.
7. **Known limits.** ORM migration APIs (`knex.schema.dropTable`, EF `DropTable`) are not parsed. A migration's
   goose-style `Down` section counts as destructive. A string that merely mentions `TRUNCATE` or "delete from" is
   refused. All three err on the refusing side.
