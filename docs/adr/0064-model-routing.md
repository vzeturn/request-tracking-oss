# ADR 0064: Model routing by difficulty, ops agent caps by job type, hub skill library

Date: 2026-11-20 · Status: accepted · Request: RT-0376

## Context
The hub's AI ran ten modules in `src/ai`, each with its own `DEFAULT_MODEL` constant, mostly the same Sonnet model,
with no notion of how hard a job is. The ops agent capped every request at 8 API calls, so a one-step look-up could
spend as much as an investigation and an investigation could not go deeper. The hub had no skill library of its own:
nothing told its agents how to investigate, verify a delivery, read a runbook or use project knowledge. The owner
asked to route by difficulty, cap ops runs by job type with a per-request cost cap, and give the hub its own skills,
all within the hub-wide budget of ADR 0035 (50 USD/week, at most 10/day, 150/month).

## Decision
- **One routing table**, `src/ai/models.ts`. Job kinds map to a tier; tiers map to models:
  cheap `claude-haiku-5-5`, strong `claude-sonnet-5-5`, top `claude-opus-5-5`.

  | Job kind | Tier |
  |---|---|
  | customerEnrich, acceptCheck.simple, triager.simple, brief, opsAgent.lookup, healthCheck.triage | cheap |
  | intake (until intake.ts reads the table), acceptCheck.complex, splitter, opsAgent.change, opsAgent.investigate, healthCheck.escalate, selfImprove | strong |
  | triager.incident (second reading of a complex request) | top |

  Every existing variable keeps its meaning and wins for its feature's jobs: `TRIAGE_MODEL`, `TRIAGE_ESCALATE_MODEL`
  (`off` still disables), `INTAKE_MODEL` (intake and splitter), `BRIEF_MODEL`, `CUSTOMER_MODEL`, `OPS_MODEL` (all ops
  jobs), `ACCEPT_MODEL` (both acceptance kinds), `HEALTH_MODEL`, `HEALTH_ESCALATE_MODEL`, `IMPROVE_MODEL`. No new
  variable. Defaults that change: the customer web lookup moves from Sonnet to Haiku; the ops agent runs look-ups on
  Haiku. Everything else keeps its previous default.
- **"Hard" is decided from signals already present** (`isHardRequest`): priority urgent; a bug or incident with
  severity critical or blocker; the pre-review's `hard` tier (money, sign-in, data, integrations, several systems);
  a compliance doubt; or an investigation on record. The triage escalation keeps its own narrower rule (ADR 0056).
- **Budget guard**: `routeModel` (services/aiusage.ts) gives a job its stronger tier only while the tightest window of
  ADR 0035 has room for the run's worst case (for the ops agent, its per-request cap plus one worst-case call). Otherwise the job runs on the
  cheap model and `model_downgraded_budget` is logged. No budget is raised.
- **Cost per job kind, phase 1**: `recordUsage` takes the routing decision as an optional argument and logs
  `ai_job_usage` (kind, job, tier, model, cost). The `ai_usage` schema is unchanged; storing the job kind and reporting
  cost per completed job of each kind is phase 2 (needs a migration).
- **Ops agent caps by job type** (`OPS_LIMITS`): look-up 4 calls / 0.50 USD, change 8 / 1.00 USD, investigate 16 /
  1.50 USD. The job comes from the request and its pre-review (`opsJobOf`): hard or any bug -> investigate; question
  or report -> look-up; anything else -> change. A run's USD cap is the smaller of its job cap and what is left of the
  hub-wide windows and of `OPS_MONTHLY_USD`. A call starts only when its worst case (input so far at full price plus
  the whole 16k output allowance) fits the cap. The last call the caps allow gets a "conclude now" turn with every tool
  off, so a partial outcome is saved; a run that still ends at a cap (`turn_cap` or `cost_cap`) logs
  `ops_agent_cap_reached`, posts an internal "đã chạm trần" note and leaves the request to the project session. The
  instructions (rules, runbook, skills) are sent with prompt caching.
- Triage, acceptance and self-improvement results carry their routed job (`job`), ready for `recordUsage`; the
  services that record them pass it once they are next touched.
- **Hub skill library** in `.claude/skills/`: `incident-investigation`, `delivery-verification`, `project-runbook`,
  `project-knowledge`, each a `SKILL.md` with a frontmatter description saying when to use it. `scripts/gen-skills.mjs`
  copies them into `src/ai/skills.ts` so the Worker bundles them without a file loader; a test fails when the copy
  drifts. The ops agent's instructions carry the skills of its job: look-up -> project-runbook; change ->
  project-runbook + delivery-verification; investigate -> incident-investigation + project-runbook +
  delivery-verification.

## Consequences
- Changing a model or a tier is a one-line change in one file; modules no longer hold model constants.
- Look-ups and customer lookups get cheaper; investigations may spend up to 1.50 USD each, bounded by the per-request
  cap, the monthly ops cap and the hub-wide budget, and fall back to Haiku when the day is nearly spent.
- The intake assistant (`src/ai/intake.ts`) still reads its own default; the table lists it as strong to match until
  it is switched to `modelFor(env, 'intake')`, when it can move to cheap.
- The skills add roughly 1-3k input tokens to each ops run; the system prompt is the same for every run of a job, so
  it can be cached later if it matters.
- Editing a skill means running `node scripts/gen-skills.mjs` and committing both files.
