# ADR 0078: A cloud pass reads only its own project's kit; access-widening calls need the owner's one tap

Date: 2026-11-21 · Status: accepted · Request: RT-0514 (wave 2 of RT-0503) · Amends: ADR 0069

## Context
ADR 0069 gave a cloud session the iMac's full authority, including every project's kit (`cloud_secrets` with
`project_id`, `get_cloud_kit` pull) and the tools that keep or widen access (`set_cloud_kit`, `set_approval_policy`,
`handover_project`, `request_capability`). The RT-0503 audit rated prompt injection into such a session Critical (R1)
and access widening High (R4); the rubric caps the project at 79 while R1 is open. The owner chose: own project's kit
only, plus a one-tap owner confirmation for policy, kit and handover writes.

## Decision
- `cloud_secrets` returns the kit of the request's own project. A `project_id` of another project is refused
  (`forbidden`, logged `cloud_kit_cross_project_refused`); so is `get_cloud_kit` with `action: pull` on another
  project. The names-only kit log stays readable. A key from another project goes through `request_capability`.
- Step-up (`src/services/cloudStepUp.ts`, table `cloud_stepups`): from a cloud pass, `set_cloud_kit`,
  `request_capability`, `set_approval_policy` with any change (a read with only `project_id` stays free) and
  `handover_project` that touches the console channel (`mcp_url`, `mcp_token`, tool lists, `runbook`) do not run.
  The hub stores the call with its arguments sealed (AES-GCM, ops vault key), puts the request on `waiting_on owner`
  with two options "Cho phép #id: ..." / "Từ chối #id" and returns `STEP_UP_REQUIRED` with `step_up_id`.
  The owner sees what the call does and key names, never key values.
- The session saves its handoff and ends its turn. When the owner taps, the request comes back; the session calls
  `run_step_up {step_up_id}` and the hub runs exactly the stored call, once (`pending → used` atomically). Only a
  comment written by the owner counts as the answer; a deny marks the row `denied`; a step-up expires after 72 h.
  A retried call with the same arguments reuses its pending row instead of asking again.
- A handover with only `summary`/`changes` and every other iMac tool stay as in ADR 0069.

## Consequences
- An injected session can no longer read other projects' keys, write any kit, widen auto-approval or repoint the hub's
  ops channel without the owner seeing the exact call first. Cost: one owner tap per such call (rare: kit writes and
  console handovers are a few per week).
- A leaked pass is now worth one project's kit for at most 4 h, not every kit.
- Owner and iMac paths (`/mcp` with the owner's or iMac's key) are unchanged.
