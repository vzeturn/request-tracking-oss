# 0177. Prompt caching of ask() and a Message Batch path for background AI jobs

Date: 2026-11-30 · Status: accepted (hub AI, RT-1689)

## Context
RT-1689 asks to cut the hub's AI spend with prompt caching and the Batch API, without the golden score dropping below
its baseline, and to compare cost over 7 days. Most big repeated calls already cache their stable prefix: the
acceptance check (system 1 h + request prefix), the pre-review (system + shared brief, 1 h), the ops agent, chat and
customer enrichment. The shared structured-call helper `ask()` (`src/ai/healthCheck.ts`) did not: it carries the hub
code loop (one call per step, 16k output, the same rules every step), the code plan/edits/review, the health check, the
lesson book, the signal judge, the model router, the wait picker, the goal planner and the weekly narrative.

## Decision
1. **Cache in `ask()`.** `askParams()` sends the system prompt as one text block with the 5-minute ephemeral
   `cache_control` (`src/ai/promptCache.ts`). A prefix below the model's minimum cacheable length is not cached and
   costs what it did; an empty system stays a plain string. Prompt text and order are unchanged, so model behaviour is
   unchanged; only billing differs. `usageOf` already prices reads and writes.
2. **Batch path behind a setting, default off.** Setting `ai_batch_jobs`: '' / 'off' (default) = off; '1' / 'on' /
   'all' = every supported kind; or a comma list of kinds. Supported now: `lesson` (the lesson book, RT-0507): a
   rework event can wait minutes to hours for its lesson. Flipping the row needs no deploy.
3. **Engine** (`src/services/aiBatch.ts`, port `src/ai/batch.ts`): a job submits its calls of one cron run as one
   Message Batch (`submitBatch`, row in `ai_batches`, migration 0157). The cron job `ai_batches` polls open
   batches (10 per run); an ended batch is claimed by compare-and-set on its state, every answer is recorded in
   `ai_usage` at the batch price (`batchUsageOf`: cached price x 0.5; `list_cost_usd` stays the synchronous no-cache
   price, so the usage page's saving shows both discounts) and handed to the kind's handler.
4. **Key pinning.** A batch is only readable with the key that created it: the batch client uses one direct key
   (slot 2, else 1) with no failover, stores the slot with the batch and polls with the same slot. The gateway key
   (slot 3, Kiro) is never used. A batch whose key is gone is closed as `failed` and its items reach the handler as
   errored (lessons stored as `unclassified`, as an unreadable synchronous answer already is).
5. **No lost work.** If the batch API refuses a submit, the run makes the same calls synchronously. A poll failure
   leaves the batch open for the next run. A handler failure is logged and kept on the row.
6. **Not batched:** the acceptance check (multi-turn tool loop with hub-side tools), customer enrichment (owner
   waits for it), the weekly report narrative (posted in the same run; one call a week). A new kind is added to
   `BATCH_KINDS` with a handler in `ops.ts`.

## Consequences
- Lesson patterns of one batch are chosen without seeing each other (a synchronous run reuses a slug created earlier
  in the same run); `normalisePattern` and the known-pattern list keep the drift small.
- `ai_batches` grows by at most one row per cron run while a kind is on; rows are small (context, not prompts).
- **Golden gate:** `src/ai/healthCheck.ts`, `usage.ts`, `lessons.ts` and the new `promptCache.ts` are in the golden
  set's import graph, so `pnpm golden:gate` blocks the deploy until `pnpm eval:golden` passes at or above
  `eval/baseline.json` and `eval/golden-pass.json` is committed (the base master was already blocked before this
  change). Run it at deploy; do not lower the baseline.
- 7-day comparison: `scripts/ai-cost-compare.sh <deploy time>` (docs/RUNBOOK.md, "AI cost: baseline vs new").
