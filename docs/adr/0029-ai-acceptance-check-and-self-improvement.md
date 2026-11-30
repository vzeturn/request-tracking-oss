# ADR 0029 — AI acceptance check, ops evidence and the weekly self-improvement loop

Date: 2026-11-18 · Status: accepted · Request: RT-0171

## Context

The hub's AI already pre-reviews requests (ADR 0019), auto-approves routine ones (ADR 0028) and settles no-code
requests through project consoles (ADR 0027). Three gaps remained: an ops delivery carried only free-text
verification; every delivery waited for a human to accept it; and nothing made the AI better from week to week. The
owner asked for (1) evidence on every AI delivery, (2) an AI acceptance check, and (3) a weekly review that makes
"more work done by the AI at lower cost" its single goal, plus an immediate request whenever a missing tool, key,
environment or access blocks urgent work now.

## Decision

- **Ops evidence** (`src/services/evidence.ts`): when the ops agent finishes `done`, the hub stores a Markdown
  attachment on the request (tool call, input summary, result excerpt, timestamp, actions). The console key, bearer
  tokens, `sk-` keys, `key/token/secret/password=` pairs and long hex strings are masked. `verification` names the
  file; a `done` with an empty verification (< 10 chars) is not delivered. The agent output gains `missing_tools`.
- **Acceptance check** (`src/services/acceptCheck.ts`, `src/ai/acceptCheck.ts`), on the 5-minute cron, one request
  per run: the oldest request delivered in the last 7 days, not waiting on the owner, with no check for that delivery
  (`accept_checks`, unique per request + `delivered_at`; a run stuck 15 min is marked failed). The model grades each
  acceptance criterion `met / not_met / unverifiable` (read-only console tools when the project handed one over); any
  `not_met` forces `fail`, any `unverifiable` forces at least `missing_evidence`. A public comment "AI kiểm tra nghiệm
  thu" (table) and an evidence file are posted as `Trợ lý AI (nghiệm thu)`. Pass: an owner-direct request is accepted
  by the AI acceptor; a partner request keeps its acceptance for the partner but the auto-accept window after the
  usual notice shrinks to `AUTO_ACCEPT_PASS_HOURS` (default 24) via event `ai_accept_pass`. Fail / missing evidence:
  reopened with the missing list (`ai_accept_sendback`); after two send-backs the third goes to the owner
  (`waiting_on = owner`).
- **Weekly self-improvement** (`src/services/selfImprove.ts`, `src/ai/selfImprove.ts`, `src/services/improveSignals.ts`,
  `src/services/improveScore.ts`): Monday from 01:00 UTC, once per week (setting `self_improve_week`, claimed before
  the call). A **scorecard** for the last 7 days — AI-finished steps (AI approvals, ops done, AI/rule acceptances) vs
  human steps, AI share, spend by kind from `ai_usage`, spend per AI-finished step, caps reached — is stored as
  setting `self_improve_score:<week>`, compared with last week's, sent to the model and appended to every proposal.
  Signals add ops/check stops, owner overrides of AI decisions, missing tools per project, held auto-approval
  reasons, triage recommendations and open proposals. The model ranks at most 3 proposals by work unlocked ÷ cost and
  prefers cheap levers (cheaper model per step, prompt caching, fewer turns, read tools instead of a code session).
- **Proposals** are requests with `origin = 'ai_self'`, status `submitted`, actor `Trợ lý AI (tự nâng cấp)`, never
  approved by any AI (autoApprove must skip them), deduped against open requests of the same project (normalised
  title key or Jaccard ≥ 0.6). A key, environment or access is asked of the project that manages it, which hands it
  over through `handover_project` after the owner approves.
- **Immediate gap**: when the ops agent or the acceptance check stops on a `high`/`urgent` request with
  `missing_tools`, a proposal is filed at once on that project with the same priority, naming the blocked request code.
- **Cost**: accept + improve share `ACCEPT_MONTHLY_USD` (default 10). No key or over the cap: skip with a structured
  log, no retry storm. Kill switches `ACCEPT_CHECK_OFF`, `IMPROVE_OFF`; models `ACCEPT_MODEL`, `IMPROVE_MODEL`.
- Migration `0029_ai_loop.sql`: `requests.origin/origin_key`, `ops_runs.note/missing_tools`, table `accept_checks`,
  `ai_usage.kind` adds `accept`, `improve`.

## Consequences

- The ops evidence file is visible to the partner (redacted); a console that echoes secrets in an unusual shape could
  still leak one — redaction is best effort beyond the exact key.
- AI-actor detection in signals and the scorecard is by actor name (`AI` in the name, or the auto-accept system name).
- The acceptance check sees attachment names, not image contents.
- Partner acceptance stays with the partner; the AI only shortens the waiting window.

## Addendum — per-criterion verdict and routing (RT-0176, 2026-11-18)

- One missing criterion no longer hides the met ones (RT-0006 was sent back whole although only on-site items were
  unproven). Each criterion is `met` / `not_met` / `needs_evidence` / `external`, with `needed` (one sentence) and
  `provider` (`team` / `partner` / `owner`). The overall verdict is computed in code, never taken from the model.
- Routing of missing evidence: any team item or a fail → sent back as before (two send-backs, then the owner); owner
  items without team items → stays `delivered` with `waiting_on = owner` (no reopen, so the owner can still accept;
  cron and auto-accept already skip such rows); only partner items → stays `delivered`, the comment asks the requester
  to confirm the listed items, normal auto-accept window (no `ai_accept_pass`).
- Closing level unchanged: all met → owner-direct accepted by the AI, partner request gets the shortened window.
- Owner re-run through the web API `POST /api/requests/:id/accept-check` (owner only). The MCP serves agents, which
  have no owner actions, so no MCP tool was added. A re-run of an already checked delivery records a second
  `accept_checks` row keyed `<delivered_at>#recheck:<time>`; `dry: true` records nothing but an internal comment and
  its cost.
- Scorecard: an AI acceptance step is a check with every criterion met; an accept event on a request that already
  had such a check is not counted again, whoever clicked it.
