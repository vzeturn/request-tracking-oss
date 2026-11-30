# Blue-green deploy standard (RT-1360, ADR 0153)

Goal: a release never interrupts users. Fly apps deploy with `strategy = "bluegreen"`; Cloudflare Workers ship through
gradual versions. This file is the copy that lives with the shared scripts; the rule numbers match the global standard
(`~/.claude/docs/deploy-bluegreen.md`), which project gates cite as "rule 3".

## Why
One machine on `rolling` (the Fly default) is stopped before the new one is healthy, so every deploy leaves a gap (seen on
app-arrival). Blue-green boots the new machines beside the old ones, switches traffic only after every health check passes,
then destroys the old ones. A Worker `wrangler deploy` moves 100% of traffic at once; gradual versions let a slice of traffic
prove the new version first.

## Rules
1. fly.toml: `[deploy] strategy = "bluegreen"`, keep `release_command` for migrations (it runs before any new machine takes
   traffic). An http check on a READY path (DB reachable, migrations applied, e.g. `/health/ready`) is required: Fly refuses
   bluegreen without a check, and a liveness-only check can switch traffic to a machine that cannot serve yet. Set
   `kill_timeout` (30s is usual) so the old colour drains in-flight requests.
2. No volume: Fly bluegreen does not run with `[[mounts]]`. Move the state out (files to R2, keys and settings to Postgres)
   first; until then the app stays on rolling and is listed below as an exception with its blocker.
3. Migrations are expand/contract. The old and the new version share one database for minutes. Release N only adds (nullable or
   defaulted columns, new tables, new indexes `CONCURRENTLY`); release N+1 removes what N no longer reads. Never drop, rename,
   retype, `SET NOT NULL`, `TRUNCATE` or add a `NOT NULL` column without a default in the release that changes the code. The
   repo gate rejects such a file unless it carries `-- bluegreen-unsafe: <reason>` and the reason says how the deploy stays
   safe (a maintenance window, or a SQLite table rebuild that keeps every column).
4. Two versions run at once: schedulers, sweepers and one-shot jobs take a PG advisory lock (`pg_try_advisory_lock`) so blue
   and green never run the same job twice; row-claimed queues (`FOR UPDATE SKIP LOCKED`) are already safe. Long-poll agents
   (dl-agent, the Check-In agent) reconnect on their own; keep the poll hold below the health-check grace window.
5. Sessions, cookies and data-protection keys are shared (Postgres), never machine-local, so a request can land on either colour.
6. Canary after the switch (`scripts/canary.mjs`, ADR 0142): healthy = done, nothing to wait for (no soak); a breach redeploys the
   previous image (Fly) or rolls the Worker back, and files an incident on the hub.
7. Capacity: during the swap the app runs twice its machines for a few minutes; size for it (no plan change needed).
8. Cloudflare Workers: `wrangler versions upload`, `wrangler versions deploy new@10% old@90%`, canary pinned to the new version,
   then `new@100%` and `wrangler triggers deploy`; rollback = `wrangler rollback <old>`. A Durable Object class added, renamed or
   deleted cannot go through `versions upload` and ships with one full `wrangler deploy`. While traffic is split, each Durable
   Object instance runs one version for callers of both, so a DO's RPC/fetch contract changes additively too.
9. No auto-deploy: deploys run by hand through the repo gate (unchanged).

## Shared script
`scripts/bluegreen-deploy.mjs` (pure logic in `scripts/bluegreenCore.mjs`, tested in `test/bluegreen.test.ts`). Run it from the
app's own repo with the path of this repo's script:

| Command | What it does | Exit |
|---|---|---|
| `preflight --config fly.toml` | Rules 1-2 on `fly config show --local` (needs a Fly token): strategy, no mounts, a check; warns on no ready path or no `kill_timeout` | 0 ok, 1 refused |
| `check-migrations --dir <dir> [--base origin/master] [--all]` | Rule 3 on the `.sql` files added since the base (every file with `--all`) | 0 ok, 1 unmarked contract change, 2 cannot check |
| `deploy --config fly.toml --app <app> --project <rt-project> --url https://<host>/<ready path> [--probe-url] [--settle 20] [--canary-minutes 15] [--no-canary] [-- <fly deploy args>]` | preflight, `fly deploy --strategy bluegreen` while a 1-second probe measures downtime, then the canary; prints one `bluegreen_done` JSON line (releases, downtime, machine states, canary) | 0 done, 1 refused or fly deploy failed (old machines keep serving), 2 canary rolled back, 3 deployed but the probe saw downtime |

The migration scanner flags `DROP TABLE/SCHEMA/TYPE/DOMAIN/SEQUENCE`, `DROP COLUMN`, `RENAME`, `ALTER COLUMN ... TYPE`, `SET NOT
NULL`, `ADD COLUMN ... NOT NULL` without a default (identity, generated and serial columns fill themselves), `TRUNCATE`, and a
dropped view or function the same file does not create again. Index, constraint, trigger and policy drops pass. Comments and
string literals are ignored; DDL inside `DO $$ ... $$` blocks is read. Repos with their own gate keep it (Spa
`tools/migration-bluegreen-gate.mjs`, Harbor `tools/migration-safety-lib.mjs`, E-Invoice `make migsafe`); the others call
`check-migrations` from their deploy gate.

Request Tracking's own D1: `test/migrationSafety.test.ts` holds every migration after 0138 to rule 3, because a gradual deploy
runs two Worker versions on one D1. 13 of the 130 earlier files are SQLite table rebuilds (`DROP TABLE` + `RENAME TO`); a new
rebuild needs the marker, e.g. `-- bluegreen-unsafe: table rebuild keeps every column`.

## Runbook

### Fly app
1. Audit once: `preflight`, the workers and schedulers (rule 4), session and key storage (rule 5), the last migrations
   (`check-migrations --all` shows history; fix forward, not backward).
2. Set `[deploy] strategy = "bluegreen"`, a ready check and `kill_timeout`; add `check-migrations` (or the repo's own gate) to
   the deploy gate.
3. Deploy: `node ~/Projects/request-tracking/scripts/bluegreen-deploy.mjs deploy --config fly.toml --app <app> --project <rt-project>
   --url https://<host>/health/ready`. Record the `bluegreen_done` line on the RT request: `downtime.failed` must be 0.
4. Exit 3 (downtime seen): the release is live and healthy but the standard broke; read `downtime.failures` and
   `first_failure_at` against the fly deploy log before the next deploy.

### Request Tracking Worker
- `pnpm run deploy` is gradual by default: upload, 10% for 5 minutes with `canary.mjs --pin` probing `/healthz` through
  `Cloudflare-Workers-Version-Overrides: request-tracking="<new id>"`, 100%, `wrangler triggers deploy`, evidence, the
  15-minute canary. `--gradual-percent` and `--gradual-minutes` tune the stage.
  RT-1530 risk classes: a light deploy (docs, markdown, tests, golden files only) uses a 90 s stage plus a 3 min post-promote check that stops early at 20 healthy samples, and skips tests when the tree hash equals the last pass; a risky deploy (any code or migration) keeps 5 min + 15 min and always tests. Measured 2026-11-28: light 178 s, risky 1371 s, against 9 and 25 min before. ADR 0170 (2026-11-29) adds a standard class: a small code change (≤ 400 lines, ≤ 12 files, no risky hint) runs all tests but gets the light windows; a stale golden gate now runs inside the parallel stage.
- A Durable Object class change: `pnpm run deploy -- --full-deploy` (the upload step says so when it refuses).
- A deploy refuses to start while the last deployment is still split. Finish it with
  `pnpm exec wrangler versions deploy <new>@100% -y` then `pnpm exec wrangler triggers deploy`, or end it with
  `pnpm exec wrangler rollback <old> -y`.

### Other Workers (project frontends)
Same commands by hand from the project's repo: `wrangler versions upload`, `wrangler versions deploy <new>@10% <old>@90% -y`,
`node ~/Projects/request-tracking/scripts/canary.mjs --target worker --worker <name> --pin --version <new> --previous <old>
--project <rt-project> --url https://<host>/<health> --minutes 5 --interval 10`, then `<new>@100%` and `wrangler triggers deploy`.

## Per-app status (preflight on the checked-in configs, 2026-11-28)
| App | Status |
|---|---|
| app-arrival (Check-In) | bluegreen, `/health/ready`, `release_command`, `kill_timeout` 30s + SIGINT, no volume (RT-1361, RT-1360) |
| app-membership-hub, demo-spa-hub | bluegreen, `/health/live` + `/health/ready`, own migration gate |
| app-padorder-demo | bluegreen, `/health/ready` |
| app-einvoice | bluegreen, `/healthz` liveness-only on purpose (database scales to zero, ADR 0031), `kill_timeout` 30, no volume, migsafe gate. Deployed 2026-11-28: 174 probe samples, failed 0, canary healthy (RT-1360) |
| acme-inventory | bluegreen, `/healthz` only, no volume, no `release_command` (the API migrates on boot), 2 machines, `kill_timeout` 30s. Deployed 2026-11-28: 167 samples, failed 0, canary healthy. `/healthz/db` is not a check: it answers 503 whenever the PMS database is unreachable, which made the first attempt roll back (RT-1360) |
| app-padorder-staging | `deploy/cloud/fly.staging.toml` is bluegreen (preflight ok, merged), but the Fly app does not exist today, so nothing is deployed; the first `fly deploy` creates it with the standard (RT-1360) |
| acme-einvoice-gate, einv-backup | exception: ops jobs without a service or check |
| sea-hl-hub, dl-vault | exception: volume (dl-vault keeps OpenBao Raft storage on it) |
| sea-pms-ct-sql, ct-proxy, gate | exception: test infrastructure, not user facing |
| request-tracking (Worker) | gradual versions through `pnpm run deploy` (this standard) |
