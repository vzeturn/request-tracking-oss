# ADR 0103: the hub routes each cloud request to a model and effort

Status: accepted (RT-0670, 2026-11-22). Builds on ADR 0061 (lead sessions), ADR 0064 (the hub's own AI tiers) and
RT-0476 (cloud effort metrics).

## Context
Every cloud routine ran Opus. A routine's model is fixed in its settings on claude.ai, so the hub cannot pick it per
fire. Subagents a session spawns inherited Opus because the briefs named no model, so a typo fix cost the same as a
payment change and usage ran out with work left.

## Decision
- **Routines run Sonnet** as the lead (owner switches them on claude.ai; the prompt is unchanged).
- **The hub routes every granted request** (`routeWork` in `src/services/workRouting.ts`), first match wins:

  | Row | Signal | Tier | Implementer | Reviewer | Lead may do it |
  |---|---|---|---|---|---|
  | 1 | money, payment, keys, auth, permissions, personal data, deletion (EN + VI keywords) | critical | opus / xhigh | opus | no |
  | 2 | incident with severity critical/blocker | critical | opus / xhigh | opus | no |
  | 3 | `isHardRequest`: urgent, critical bug, triage hard, compliance not ok, investigation | hard | opus / high | opus | no |
  | 4 | migration, schema, contract, sync, integration, concurrency, architecture | hard | opus / high | opus | no |
  | 5 | triage simple (or no triage, not a bug) and only wording/docs/config | light | sonnet / low | sonnet | yes |
  | 6 | anything else, including no triage | standard | sonnet / medium | sonnet | yes |

- The route is stored in `work_routes` (migration 0097), appended to the request brief, and listed in the lead brief,
  which requires every subagent to be spawned with its model and effort and forbids the Sonnet lead from writing code
  for hard/critical items.
- `record_review` takes `implementer_model`; `routeStats` (AI metrics page) shows delivered, first-round passes and
  average minutes per tier × model, so the table can be tuned from evidence.
- Instruction text the hub writes for Claude is in English from now on: the same instruction costs noticeably fewer
  tokens than Vietnamese and is followed at least as well. Text people read stays Vietnamese.

## Consequences
- Request text is partner-written: a keyword can only raise a route (more cost), never lower the triage's reading;
  the lead may raise a tier after reading the code and may never lower one.
- Per-request AI cost is still an even split over a batch (`measuredAi`), so cost by model is approximate; first-pass
  rate and minutes are exact.
- Older brief text stays Vietnamese until it is translated (follow-up request).
