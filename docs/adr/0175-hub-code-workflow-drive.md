# 0175. Hub code lane driven by a Cloudflare Workflow

Date: 2026-11-30 · Status: accepted (hub AI, RT-1687)

## Context
The hub code lane (ADR 0165, 0173) ran from the cron: a tick lasts at most ~14 minutes (`CRON_WALL_MS`), a job that is
not finished saves its loop and waits for the next 5-minute tick (>= 3 min apart). A transient fault of the runner or
the model failed the job, a Worker replaced mid-tick lost the running step, and an approved request waited for the next
cron round. RT-1687 asks for a durable driver: start within 30 s of an approval, survive a runner deploy, retry a
failed step without rerunning the whole job.

## Decision
1. **Workflow, not Durable Object alarms.** Cloudflare Workflows give per-step retries (default 5, exponential),
   step timeout, unlimited wall time across steps, `step.sleep` up to 365 days and 10,000 steps per instance; an
   alarm-based DO would need us to rebuild retry, backoff and history. Step payload (1 MiB) and CPU (30 s default, up to
   5 min) are not an issue: a step only calls `hubCodeTick` and returns `{more, idle}`.
2. **Drive** (`HubCodeDrive`, binding `HUB_DRIVE`, `services/hubCodeDriveFlow.ts`): one instance loops
   `step.do('tick-i')` (2 retries, 15 s exponential, 16 min timeout) and `step.sleep` (20 s after a busy tick, 3 min
   after an idle one) until nothing waits (`more = false`) or `MAX_TICKS`.
3. **Single instance.** `startDrive` creates `drive-<ms>` only if the heartbeat setting `hub_code_drive_beat` is
   older than `ALIVE_MS`. The 'approved' event (event bus) and the cron both call it, so an approval starts the drive
   within seconds and the cron is the safety net. Without the binding the cron runs `hubCodeTick` itself as before.
4. **Checkpoints.** After every step the job writes its loop (`checkpointLoop`). A step that dies leaves the loop
   `active` with its `owner` (the instance id); the retried step `reclaimLoops(owner)` takes it back to `paused`
   (one fault) and continues from the checkpoint. A transient error under an owner pauses the loop (`faultLoop`)
   instead of failing the job; `MAX_FAULTS = 3`, then the job fails as before. Migration 0155 adds `owner`, `faults`.
5. Steps are idempotent: a loop is taken by compare-and-set (`takeLoop`), a different owner's active loop is never
   reclaimed (tested).

## Consequences
- Deploy needs `--full-deploy` once (new Workflows binding and class).
- In-flight instance behaviour at redeploy is undocumented; checkpoints, reclaim and the cron safety net cover it.
- Metric for the 7-day criterion: `hub_code_loops.faults` and jobs failed by `WORKSPACE_LOST`/transient labels.
