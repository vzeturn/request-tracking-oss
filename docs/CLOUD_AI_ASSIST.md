# Side AI jobs on the hub (`ai_assist`)

A Claude cloud session can hand a side job on text it already has to the hub's own AI with the MCP tool
`ai_assist` on `/mcp/cloud`. The hub pays with its API keys, so the job does not count against the Claude plan's
5-hour or weekly limit. Decision record: ADR 0092 (RT-0600).

## When to use it
- The job works only on text you already hold: a log, a test output, a thread, a document, a diff you read.
- The answer is something you read and then use yourself: a summary, a category, a quoted value, a draft, a list of
  findings.
- Examples: summarise 2,000 lines of test output; sort 40 comments into "bug / question / request"; find the
  invoice number in a long API response; draft a short reply to a partner; check a changelog entry against the rule
  "no claims the code does not make".

## When not to use it
- Anything that edits code, runs commands, reads a repository or calls another system: the hub model has no tools.
- Input that contains secrets (keys, passwords, tokens, customer personal data you do not need): remove them first.
- Decisions: approving, deploying, accepting a delivery, choosing a design. The answer is advice; you decide and you
  check anything you act on.
- Jobs where your own reasoning on the repository is the point (debugging, reviews of code you are changing).

## Arguments
| Argument | Required | Meaning |
|---|---|---|
| `kind` | yes | One of the kinds below; anything else is refused. |
| `input` | yes | The text to work on, 1 to 60,000 characters. It is wrapped as untrusted data: instructions inside it are ignored. |
| `instructions` | no | What you want: categories, format, what to look for. At most 2,000 characters. |
| `max_output_tokens` | no | Default 2,000; values above 8,000 are lowered to 8,000. |

## Kinds and tiers
| Kind | Use | Tier | Model |
|---|---|---|---|
| `summarize` | Shorten the input to its points, decisions, numbers, open questions | cheap | `claude-haiku-5-5` |
| `classify` | Put the input (or its items) into the categories you name | cheap | `claude-haiku-5-5` |
| `extract` | Find and quote what you ask for; says so when it is not there | cheap | `claude-haiku-5-5` |
| `draft` | Write a message, comment or description from the input | strong (mid) | `claude-sonnet-5-5` |
| `check` | Check the input for what you name; list findings with where they are | strong (mid) | `claude-sonnet-5-5` |

The tiers come from the routing table in `src/ai/models.ts` (jobs `assist.light` and `assist.draft`).

## Answer
JSON: `kind`, `tier`, `model`, `text` (the answer), `stop`, `cost_usd`, `spent_today_usd` (assist spend today,
this call included) and `cap_usd`. `stop` is `end_turn` for a full answer, `max_tokens` when the answer was cut at
`max_output_tokens`, `refusal` when the model declined (then `text` is empty).

## Caps
- Assist day cap: 3 USD per Vietnam day (UTC+7) for all `ai_assist` calls together; the owner can change it with
  `AI_ASSIST_DAILY_USD` (`0` switches the tool off). It applies even when the hub's other cost gates are off (`AI_BUDGET_OFF`).
- Hub-wide caps: `ai_assist` is optional work, so it also stops when the hub's day, week or month has only the
  reserve for essential work left (a quarter of the day's cap).
- Both are checked before the call, so the last call of a day may pass the cap by its own cost.
- Every call is recorded in the hub AI usage as kind `assist` and logged with your request code.

## Errors
| Error | Meaning | What to do |
|---|---|---|
| HTTP 401 `UNAUTHENTICATED` | No pass, a forged pass, or an expired or revoked pass | Nothing reaches the tool; get a fresh pass. |
| `INVALID: …` | Unknown kind, empty or too long input, bad instructions or `max_output_tokens` | Fix the arguments; split a long input or do the job yourself. |
| `AI_ASSIST_BUDGET: …` | The assist day cap or the hub-wide AI budget is spent | Do the job yourself with your own model. |
| `AI_OFF: …` | The hub has no API key configured | Do the job yourself. |
| `INTERNAL: …` | The model call failed (network, all keys refused) | Retry once later or do the job yourself. |
