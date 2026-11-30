# ADR 0153: Blue-green deploys for every user-facing app

- Status: accepted (2026-11-28, RT-1360). Builds on ADR 0142 (canary with automatic rollback) and ADR 0075 (deploy provenance).

## Context

Fly apps on the default `rolling` strategy with one machine stop the old machine before the new one is healthy, so each deploy
drops requests (seen on app-arrival). `wrangler deploy` moves every request to the new Worker version at once, so a bad
version is found by users before the 15-minute canary rolls it back.

## Decision

- **Standard.** `docs/deploy-bluegreen.md`, rules 1-9 numbered as the global copy: bluegreen strategy with a ready check, no
  volumes, expand/contract migrations (`-- bluegreen-unsafe: <reason>` as the only escape), singleton jobs by advisory lock,
  shared sessions and keys, canary after the switch, Workers through gradual versions.
- **Fly.** `scripts/bluegreen-deploy.mjs` gives every repo one `preflight`, one migration scanner (`check-migrations`, exit
  0/1/2 like the Spa gate) and one `deploy` that measures downtime with a 1-second probe during the switch, then runs
  `canary.mjs --target fly`. Exit 3 means "live and healthy, but users saw errors": the release stays, the cause is found
  before the next one. Repos that already have a migration gate keep theirs.
- **Request Tracking Worker.** `pnpm run deploy` uploads a version, gives it 10% for 5 minutes while `canary.mjs --pin` probes
  it through the version-override header (a breach puts 100% back on the old version and files the incident), then 100% and
  `wrangler triggers deploy` (`versions upload` does not apply crons). `--full-deploy` keeps the one-step path for Durable
  Object class changes, which `versions upload` refuses. A deploy refuses to start over a split left open.
- **D1.** Two Worker versions share D1 during the split, so `test/migrationSafety.test.ts` holds every migration after 0138 to
  rule 3; table rebuilds carry the marker.
- Pure logic in `scripts/bluegreenCore.mjs`, unit tested in `test/bluegreen.test.ts` (preflight, scanner, probe summary,
  version parsing, split arguments).

## Consequences

- A deploy takes about 5 minutes longer for the Worker and runs two Fly machines for a few minutes.
- Durable Objects serve both Worker versions during the split (each instance runs one version), so their contract changes
  additively, like the database.
- Apps with a volume stay on rolling as listed exceptions until their state moves out.

## Limits

- Written and tested in a session without Fly or Cloudflare deploy rights: `preflight` was run on every checked-in fly.toml
  (`fly config show --local`), `check-migrations` on RT's migrations, `canary.mjs --pin` as a dry run against production
  `/healthz`. The Fly `deploy` command and the Worker gradual path run for the first time on the next real deploy, which
  should be watched and its `bluegreen_done` / `gradual_promoted` lines recorded on RT-1360.
- The scanner is textual: DDL built inside `EXECUTE '...'` strings is not seen.
