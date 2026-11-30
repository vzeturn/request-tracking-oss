# Runbook: the commands of this repository

One page of ready-made commands, each with its parameters. When a chain of commands is typed a second time it becomes
a script here instead (owner rule, 2026-11-30): add the script under `scripts/`, give it a header comment with usage
lines, and add a row below. The scripts' own header comments are the full reference; `docs/PLAYBOOK.md` is the method
(how AI-run work is governed), this file is the hands-on part.

Conventions: run from the repo root; heavy commands (install, build, full tests, deploy) go through the machine's
heavy-job lock when it has one; secrets come from the environment or `deploy/secrets/` (git-ignored) and are never
passed on a command line; every script exits non-zero on failure and most print one JSON line per step.

## Daily loop

| Goal | Command | Notes |
|---|---|---|
| Check what I changed | `pnpm x check` | typecheck + only the tests related to changed files |
| Branch, commit, PR, merge | `pnpm x pr "<type(scope): message>"` | Conventional Commits, merge commit |
| Check + PR + deploy | `pnpm x ship "<message>"` | the deploy gates still apply |
| Is the golden pass valid? | `pnpm x golden` | else `pnpm eval:golden` |
| What waits on the owner? | `pnpm x owner` | read-only query |
| Lint / types / tests | `pnpm lint`, `pnpm typecheck`, `pnpm exec vitest run <files>` | test only what changed |

## Run it locally

| Goal | Command | Notes |
|---|---|---|
| First run of a fresh clone | `pnpm install && pnpm setup:local` | no cloud account, no private file; `--no-sample` skips sample data |
| Start the hub locally | `pnpm build:web && pnpm dev:local` | http://localhost:8787, remote-only bindings off |
| SPA with hot reload | `pnpm dev:web` | |
| Local migrations | `pnpm db:migrate:local` | |
| Render wrangler.jsonc | `pnpm config` | template + private overlay, `docs/DEPLOY-CONFIG.md` |

## Deploy and release

| Goal | Command | Notes |
|---|---|---|
| Apply remote migrations | `pnpm db:migrate` | needs the overlay; before the deploy |
| Deploy the hub | `pnpm run deploy [--fast] [--request RT-nnnn]` | clean master only; golden, migration, budget gates; signed provenance |
| Canary after a release | `node scripts/canary.mjs --target worker --url <origin>/healthz --version <id> [--previous <id>]` | rolls back by itself; `--target fly --app <app>` for Fly apps |
| Blue-green deploy of a Fly app | `node scripts/bluegreen-deploy.mjs preflight\|check-migrations\|deploy ...` | run from the app's repo, `docs/deploy-bluegreen.md` |
| Deploy the code runner | `./deploy/code-runner/deploy.sh` | values from env or `deploy/secrets/code-runner.env` |
| Gates on their own | `pnpm golden:gate`, `node scripts/migration-gate.mjs`, `pnpm budget`, `pnpm perf:gate` | |
| Coverage ratchet | `pnpm test:coverage` | `node scripts/coverage-ratchet.mjs --update` only raises |

## Your own copy (another Cloudflare account)

| Goal | Command | Notes |
|---|---|---|
| First deploy in one command | `pnpm setup:cloud --owner <email> [--account <id>] [--url <origin>] [--worker N] [--db N] [--bucket N] [--queue N] [--org demo] [--no-sample]` | creates D1, R2, queue, overlay; migrates; deploys; prints a one-time sign-in link. R2 and Queues must be enabled on the account. Safe to run again |
| Remove a test copy | `node scripts/teardown-cloud.mjs --worker N --db N --bucket N --queue N --confirm <worker> [--account <id>]` | no defaults; refuses the names of this checkout's own overlay; the database is gone for good |

## Public copy of the repository

| Goal | Command | Notes |
|---|---|---|
| Is the tree exportable? | `node scripts/public-export.mjs --out <empty dir> --check` | fails while a forbidden name is left, `docs/PUBLIC-EXPORT.md` |
| Make the export | `node scripts/public-export.mjs --out <empty dir> --init-git` | |
| Prove the export works for a stranger | `node scripts/public-verify.mjs --out <empty dir> [--skip-tests] [--skip-run] [--port 8799] [--allow-dirty]` | export, install, setup:local, typecheck, build, tests, secret scan, local run |
| Publish the export (first time or an update) | `scripts/public-publish.sh <public remote url> [--dry-run] [--skip-tests] [--message "text"]` | verifies, then one new commit on the public repo; remote also from `RT_PUBLIC_REMOTE`; `docs/PUBLIC-EXPORT.md` |

## Watcher (the machine that starts sessions)

| Goal | Command | Notes |
|---|---|---|
| Pause this machine until a time | `scripts/watcher-pause.sh 13:00` or `... 2026-12-01T08:00:00+07:00` | running sessions go on; ends by itself |
| Resume now / look | `scripts/watcher-pause.sh off`, `scripts/watcher-pause.sh status` | |
| Print the hub origin for a shell script | `node scripts/hub-url.mjs [VARIABLE]` | |
| One-time device link for the owner | `scripts/device-link.sh "<device name>"` | first device and recovery |

## Backup and recovery

| Goal | Command | Notes |
|---|---|---|
| Weekly backup + restore drill | `node scripts/backup-drill.mjs` | targets in `scripts/backup-drill.targets.json`, `docs/RECOVERY.md` |
| Drop / rebuild the request search index around a manual D1 export or after a restore | `node scripts/search-index.mjs drop`, `... rebuild`, `... status` | `wrangler d1 export` refuses virtual tables (ADR 0174); the drill does it itself |
| Make a D1 export importable | `python3 -I scripts/d1-dump-ordered.py export.sql ordered.sql` | parents first, self-references last |

## AI quality and cost

| Goal | Command | Notes |
|---|---|---|
| Golden set | `pnpm eval:golden` | `docs/AI_GOLDEN_SET.md` |
| Prompt-injection suite | `pnpm ai:injection [--only id1,id2]` | refreshes the baseline at >= 95 % |
| Compare two models on triage | `pnpm tsx scripts/compare-triage-models.ts requests.json [--a <model>] [--b <model>]` | |
| Why deliveries are not accepted yet | `pnpm evidence:gap [--project <id>] [--json]` | |
| Refresh the cost page | `scripts/cost-refresh.sh` | `RT_AI_DAYS_BACK=30` backfills |
| Regenerate bundled skills | `node scripts/gen-skills.mjs [--check]` | after editing `.claude/skills` |
| UX ratchet | `pnpm ux:audit [--runs 5] [--update]` | |

## Keys and wiring (input is hidden, nothing is printed)

| Goal | Command |
|---|---|
| Routine trigger of Claude account n | `scripts/set-account-fire.sh` |
| Second / third AI key | `scripts/set-second-api-key.sh`, `scripts/set-third-api-key.sh`, `scripts/set-kiro-key.sh` |
| Discord decision cards | `scripts/discord-setup.sh` (`docs/DISCORD_SETUP.md`) |

## When something is wrong

| Symptom | First step |
|---|---|
| Deploy refused: migration missing | `pnpm db:migrate`, then deploy again |
| Deploy refused: golden gate | `pnpm eval:golden`, commit the pass file, deploy again |
| Bad release | the canary rolls back; by hand `wrangler rollback` to the previous version id |
| Data loss or a bad migration | `docs/RECOVERY.md` |
| Watcher starts nothing | `scripts/watcher-pause.sh status`, then the watcher log |
| setup:cloud stopped half-way | fix the cause it printed and run the same command again |
