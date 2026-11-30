# ADR 0092: cloud sessions hand side AI jobs to the hub ("ai_assist")

Status: accepted (RT-0600, 2026-11-21). Builds on the cloud pass (ADR 0044), the hub AI budget (ADR 0035), model
routing (ADR 0064), the per-key budget (RT-0575) and the untrusted-data framing (RT-0503).

## Context
Cloud Claude sessions run on the owner's two Claude plan accounts. Each account has a 5-hour and a weekly usage
limit. Part of a session's work is side jobs on text it already holds: summarising a log or a thread, sorting items
into categories, finding a value in a long output, drafting a comment, checking a list against a rule. These jobs
do not need the session's repository, tools or judgement. Each one still spends the plan's limit. The hub already
holds its own Anthropic API keys (slots 1 to 3, slot 3 behind the private Kiro proxy), a routing table of model
tiers and a hub-wide AI budget. The owner asked that such side jobs go to the hub AI instead.

## Decision
- **One tool, only on the cloud door.** `ai_assist` is listed and served only by `/mcp/cloud`
  (`src/mcp/aiAssistTool.ts`, wired in `src/mcp/cloud.ts`). The cloud pass is checked before any tool runs, so a
  missing, forged, expired or revoked pass gets HTTP 401 and never reaches it. The tool is not in `TOOLS` or
  `PARTNER_TOOLS`, so the owner's and iMac's `/mcp` door and the partner door do not offer it.
- **Fixed kinds, routed by the one routing table.** `summarize`, `classify` and `extract` map to the routing job
  `assist.light` (cheap tier, `claude-haiku-5-5`); `draft` and `check` map to `assist.draft` (strong tier,
  `claude-sonnet-5-5`), both in `src/ai/models.ts`. Any other kind is refused with `INVALID`. The job has no
  override variable; a tier change is made in the routing table.
- **Bounded jobs.** Input: 1 to 60,000 characters. Instructions: at most 2,000 characters. Output: 2,000 tokens by
  default, at most 8,000 (a larger `max_output_tokens` is lowered to 8,000). The call has no tools and no thinking.
  It runs on the background key lane (starts on the last configured key) with one retry and a 120-second timeout.
- **Input is data.** The input goes into the user turn inside an `<untrusted_data source="assist_input">` block
  (`untrusted()` in `src/ai/untrusted.ts`), and the system prompt carries `UNTRUSTED_RULE`. The session's
  instructions are task text outside that block; the system prompt says they may narrow the task or the format and
  cannot change its rules. The model only answers: it has no tools, so nothing in the input can make the hub act.
- **Its own day cap, then the hub-wide caps.** Before each call the hub sums today's `assist` spend (Vietnam day,
  UTC+7). At or above `AI_ASSIST_DAILY_USD` (default 3 USD) the call is refused. It is then checked against the
  hub-wide day, week and month as optional work (`OPTIONAL_KINDS`), so it stops while a quarter of the day's cap
  (`OPTIONAL_RESERVE`) is still left for essential work. `AI_BUDGET_OFF=1` lifts the hub-wide check as for every
  other kind, but not the assist cap: a refused side job only means the session does it itself. A refusal is the
  tool error `AI_ASSIST_BUDGET: …` with a Vietnamese message that tells the session to do the job itself.
- **Cost is recorded like every hub AI call.** `recordUsage` writes one `ai_usage` row with the new kind `assist`
  (migration 0088 rebuilds the table to add `assist` to the kind CHECK list; no new column). Each call also logs
  `{"event":"ai_assist"}` with the request code of the pass, the kind, tier, model, input size, stop reason and
  cost. The AI metrics page labels the kind "Việc phụ của phiên cloud".

## Consequences
- A side job sent to the hub costs hub API credit instead of the plan's limit: well under 0.01 USD for a short cheap
  job, about 0.12 USD for the largest `check` (60,000 characters, roughly 20,000 input tokens at 2 USD per million,
  plus 8,000 output tokens at 10 USD per million).
- The cap is checked before the call, so the last call of a day, or several calls at the same moment, can pass the
  3 USD cap by their own cost.
- The request code is in the Worker log only, not in `ai_usage`; spend per request needs the log.
- The answer is advice from a smaller model. The session stays responsible for anything it acts on, and must not
  put secrets in the input.
- `src/ai/models.ts`, `src/services/aiusage.ts` and `src/env.ts` are guarded by the golden-set gate (RT-0521), so a
  deploy needs a fresh `pnpm eval:golden` pass.
