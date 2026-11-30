# ADR 0169: Project lease dispatch policy

Date: 2026-11-29. Status: accepted (owner rule, hub AI design).

## Context
The owner (2026-11-29) asked for these rules:
- Request Tracking work, and work that needs the iMac, is done only by the iMac.
- Other projects go to the cloud.
- Each project has one request in work at a time, unless there is certainly no conflict. This keeps merge conflicts rare.
- One cloud session works a project's requests in sequence, instead of several sessions each taking one.

The owner then asked the hub AI to choose the strongest dispatch policy for efficiency, quality, cost and time.

Before this change:
- sessions_per_project capped only live cloud passes. An iMac claim or a hub-runner job on the same project did not count, so two lanes could edit one repo at once.
- request-tracking was a hub code lane project.

## Decision
1. **Lanes by project.** Tuning `imac_only_projects` defaults to `["request-tracking"]`.
   - The open requests of these projects are marked "bắt buộc iMac" with `imac_pref = 6` (`markImacOnlyProjects`, run in `syncImacPreference`).
   - `releaseNonPhysicalMarks` never removes a mark with `imac_pref = 6`.
   - Cloud dispatch skips these projects, and the hub lane never takes requires_imac work.
   - A mark the owner removed by hand (`imac_pref = 2`) is not put back. A request a session holds now keeps its session until the claim ends.
2. **One project lease across all lanes.**
   - Cloud dispatch does not hand a project's request to a new session while another of its requests is `in_progress` under a live non-cloud claim (iMac, hub, another machine).
   - Live tuning: `sessions_per_project = 1`.
   - The lease is the claim itself (`claim_until`), so it expires when the worker goes silent. No new table is needed.
3. **Sticky sequential session.**
   - A session that asks with its `projectId` gets that project's next request first (the existing waiting-session path).
   - Live tuning `session_max_batches = 8` and `session_max_minutes = 180` let one session drain a queue.
4. **Lane choice for the other projects:**
   - hub runner: simple and medium code, the cheapest lane with a large budget (RT-1621);
   - cloud session: complex or risky work;
   - iMac: Request Tracking and physical work.
   Incidents and unblockers still jump the queue, but they wait for, or go to, the lease holder of their project.

## Consequences
- There are fewer parallel branches per repo, so fewer rebases and conflicts. Throughput comes from many projects in parallel, not many sessions on one project.
- A long silent claim blocks its project until it expires. The stall release (STALL_MINUTES) bounds this.
- To set the rule aside, set `imac_only_projects` to `[]` with `set_dispatch_tuning`, or raise `sessions_per_project`.
