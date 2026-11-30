# ADR 0162: A delivery with an open task is refused, and never closes by itself

- Status: accepted (2026-11-28, RT-1525). Builds on RT-1354 (deliver proof gate: a task must exist), ADR 0156
  (acceptance sweep and waivers) and ADR 0161 (hub self-accept).

## Context

The owner found (28/11) that many requests reached "accepted" while some of their tasks were still `todo` or `doing`.
The deliver proof gate (`src/services/deliverProof.ts`) only checked that a feature or bug had a task (or
`no_tasks_reason`), not that the tasks were finished. Every automatic path then closed the delivery: the team's own
verification at deliver/confirm_delivery, the AI acceptance check pass, the auto-accept time rule, the acceptance
sweep and the hub self-accept. The owner had no line on the acceptance check saying the tasks were unfinished.

## Decision

1. **Deliver refuses open tasks** (proof gate, same `deliver_proof_gate` mode: refuse / flag / off). While any task of
   the request is `todo` or `doing`, deliver is INVALID with field `update_task`. The message names each open task
   (`#id "title" (chưa làm|đang làm)`, ten at most) and says how to close it: `update_task` status `done`, or
   `cancelled` with a note. A caller that must hand over anyway passes `open_tasks_reason` (at least 10 characters);
   it is logged as the event `deliver_open_tasks_reason` (also with the gate off, since it is the owner's note).
2. **No automatic close while a task is open** (setting `open_tasks_gate`, default on, "off" restores the old
   behaviour). The delivery stays `delivered` and logs `open_tasks_hold` at deliver and confirm_delivery even with a
   full verification. `systemAcceptBlock` returns `open_tasks` (auto-accept), `acceptGate` refuses any system or AI
   actor (`system:*`, `ai:*`), the AI check pass logs `open_tasks_hold` instead of accepting, and
   `acceptanceBlockers` adds an `open_tasks` blocker that cannot be waived, so the sweep never accepts and
   `runSelfAccept` treats it as a line for a person (it asks the owner, never accepts). The owner in person can still
   accept.
3. **Deterministic line on the acceptance check** (`tasksLine`, `src/services/openTasks.ts`): every AI check comment
   (fresh, reused and dry run) ends with "Nhiệm vụ (kiểm tra cố định, không qua AI)": all tasks done (done/total,
   cancelled tasks not counted), or which are open plus the hand-over reason given for this delivery.

## Consequences

- Teams close tasks with `update_task` before deliver; the MCP `deliver` description says so and documents
  `open_tasks_reason`.
- A one-off audit (RT-1525) closed tasks of delivered requests whose evidence showed them done and commented the real gaps
  on the rest.
- No migration; settings are read at runtime (`open_tasks_gate`, `deliver_proof_gate`).
