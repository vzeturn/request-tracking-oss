# ADR 0031 — Platform self-assessment and design knowledge

Date: 2026-11-18 · Status: accepted · Request: RT-0182

## Context

The weekly self-improvement loop (ADR 0029) only optimised how much work the hub's AI finishes and at what cost. The owner
asked for the hub's AI to also judge the platform itself, UI and features, propose upgrades that move it ahead of current
tools, and build up design know-how (graphic, project and software design) to steer that.

## Decision

- `src/platform/designKnowledge.ts`: a catalogue of design knowledge in four areas (graphic/visual, product/UX, software,
  project), each entry with its source URL, what to apply, `verified_at` and `review_days`. Unchecked or overdue entries are
  listed for review, like the standards registry (ADR 0030).
- `src/platform/rubric.ts`: 14 dimensions in four groups (UI, function, engineering, vision), each judged by named
  knowledge or standards entries.
- The same weekly model call (no extra call) now also receives the rubric, the knowledge digest, the platform's repository
  snapshot (the watcher already keeps it in `project_knowledge`, clipped to 12k chars), 30-day request-flow numbers, last
  week's scores and the lessons kept so far. It returns a score 0–5 with evidence and gap per dimension, up to three new
  lessons, and may add one "platform upgrade" proposal (cap raised from 3 to 4) aimed at the weakest high-impact dimension or
  a forward-looking step. Proposals stay `submitted` for the owner and must comply with the standards registry.
- Scores are stored per week (`settings` key `platform_assessment:<week>`), lessons in `platform_lessons` (deduped, last 30).
- MCP tool `get_platform_review` exposes the latest assessment, lessons, rubric and knowledge; sessions read it before UI or
  feature work on Request Tracking.

## Consequences

- "Self-learning" is bounded: the model cannot browse; lessons come from evidence and the curated catalogue, and new
  knowledge enters the catalogue only through a reviewed code change (the weekly loop proposes the refresh).
- Prompt grows by about 8k tokens per week on one call; spend stays under the existing accept+improve cap.
- The catalogue and rubric must be kept current by hand; the test checks every rubric reference resolves.
