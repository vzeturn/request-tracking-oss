# ADR 0081: Living roadmap on the hub

Date: 2026-11-21 · Status: accepted · Request: RT-0556

## Context
The roadmap was a static artifact and `docs/ROADMAP.md`. Progress went stale as soon as requests moved, and new work
had to be planned by a person, so the roadmap could run dry and stop driving improvement.

## Decision
- Stages and items live in D1 (`roadmap_stages`, `roadmap_items`, migration 0079), seeded from `docs/ROADMAP.md`.
  Item status is never stored: it is computed from the linked requests on every read (done / doing / wait / todo /
  proposed / new).
- The owner sees it at `/roadmap`; agents read it with the `get_roadmap` MCP tool. Partners never see it.
- The weekly self-improvement run (ADR 0029) gets the roadmap in its prompt. A proposal may target a stage
  (`roadmap_stage`, `-1` = new stage). Roadmap proposals are filed with origin `ai_roadmap`; at most 3 per week are
  approved by the hub itself. A proposal that needs the owner (new spending, legal, irreversible customer-data work,
  or anything the owner must provide) stays `submitted`.
- When the last stage has fewer than 3 unfinished items, the prompt requires a `next_stage` and at least 3 items for
  it, so a new stage opens before the old one runs out.

## Consequences
- Progress is always live; the roadmap keeps growing from measured signals without the owner planning each week.
- Auto-approval is bounded (3/week, existing weekly AI budget, one model call); the owner can still reject or pause
  (`set_autonomy_pause`).
- Stage seq 0 doubles as "not a roadmap item" in proposals; acceptable because stage 0 is the closed baseline.
