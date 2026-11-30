# ADR 0142: Canary with automatic rollback after a production deploy

- Status: accepted (2026-11-25, RT-1175). Extends ADR 0138 (the hub-side watch only decided and planned a rollback).

## Decision

- **Who executes.** `scripts/canary.mjs` runs on the machine that deploys (it already holds the Cloudflare / Fly credentials; the
  hub Worker never does). `pnpm run deploy` runs it as step 6 for the Worker; Fly apps run it by hand or from their deploy
  script: `node scripts/canary.mjs --target fly --app <app> --project <rt-project-id> --url https://<app>.fly.dev/<health>`.
- **Window and SLO.** 15 minutes, one GET every 30 s (non-2xx, timeout or error = failed sample). Breach when 3 consecutive
  samples fail, or more than 10% fail (from 10 samples), or the p95 of good samples is above 3000 ms, ignoring the cold first sample (`warmup_samples`) and judged only from 20 good samples (`p95_min_samples`), so one cold start cannot roll back (RT-1230) (`DEFAULT_SLO`).
- **Rollback.** Worker: `wrangler rollback <previous version id>` (previous = version of the deployment before the newest one that served the deployed version, from
  `wrangler deployments list --json`; a rollback adds a deployment but no version, so the version list could point at a bad one). Fly: `fly deploy --image <image of the previous complete release>` (`fly releases --json`).
  A rollback that fails exits 1 and still reports `rolled_back=false`, so the incident says production runs the bad version.
- **Incident.** `POST /api/ingest/canary-rollback` (ingest bearer) files one urgent critical incident per (project, target,
  app, bad version) through `createRequest`; a repeated report reuses the open one.
- **Exit codes.** 0 healthy, 2 breached and rolled back (`deploy` then fails loudly), 1 error. `--dry-run` decides but runs no
  rollback; `--no-canary` on `deploy` skips the step (first deploy, emergency).
- Pure logic lives in `scripts/canaryCore.mjs` and is unit tested with injected probe, clock and rollback (`test/canary.test.ts`).

## Limits

- The Worker rollback and the Fly image redeploy were not run against production in the cloud session (no deploy keys for
  that and a rollback of a healthy production would itself be an incident); the commands are built from documented flags and
  the decision path is tested with fakes and a `--dry-run` against a real failing URL.
- Wrangler's rollback prompt is answered with `y` on stdin; the version list JSON shape (`id`, `metadata.created_on`) is assumed from `wrangler versions list --json`.

- **Fly scope.** This repo has no Fly deploy path, so a Fly app's own deploy script must call the canary; `--project` is required there so the incident lands on the right project. A missing `RT_INGEST_TOKEN` makes the report fail loudly (`reported=false`) instead of pretending an RT exists.
