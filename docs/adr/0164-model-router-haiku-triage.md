# ADR 0164: Model router: Haiku triage over a deterministic risk floor (RT-1526)

Status: accepted (2026-11-28). Extends ADR 0103 (model routing), 0131 (outcome ledger), 0135 (bandit routing), 0147 (Fable route).

## Context

The hub routes every cloud hand-over with a rule table (routeWork, ADR 0103) and, when switched on, a bandit that learns
from the outcome ledger (ADR 0135). Both read the request with keywords and the pre-review's tier. They do not ask what
the work really is (a label rename and a refund flow can both be "standard"), so either the floor is set high for every
request (cost) or low for some risky ones (rework). The owner (28/11) asked for a cheap pre-reading by Haiku before the
model and effort are chosen, with the objective "cost per COMPLETED task that meets the bar" (agent + review + rework),
quality as a floor. Price list per MTok in/out: Fable 5.2 8/40, Opus 5.5 4/20, Sonnet 5.5 2/10, Haiku 5.5 0.10/0.50.

## Decision

1. **Haiku triage (cron `model_router`, right after the pre-review).** Up to 8 requests per run (submitted, approved,
   in_progress) without a reading get one structured Haiku call (job `modelRouter.triage`, cheap tier, about $0.0003):
   title and description (untrusted), the project knowledge summary, the pre-review tier/risks, the declared scope paths
   and the deterministic risk hits. Out: `{task_class, model (haiku|sonnet|opus), effort, confidence, reason}`. Fable is
   never a suggestion (RT-1301 keeps Fable on the iMac route). One reading per request, kept in `model_router_triage`;
   an unusable answer is stored as `failed` and not retried (the rule route stands). Budget: the hub's `triage` day
   budget; pausable with the autonomy pause.
2. **Deterministic risk floor (code, not the model).** `risky` = money, auth, migration, data deletion or production
   operations in the title (folded ASCII, Vietnamese with and without diacritics), in the description or pre-review
   risks when the pre-review called it hard (or never read it), in the declared scope paths (migrations/, auth, payment,
   billing, secret), a critical/frontier rule tier, a severe bug/incident or a compliance violation.
   - risky: floor **opus / xhigh**, Opus reviewer, the lead may not do it itself, tier at least hard. Haiku never lowers it.
   - not risky but `floorLocked` (ADR 0135): floor = the rule route's model and effort.
   - otherwise: floor haiku / low, so the suggestion may go below the rule route.
3. **Recommendation.** Start from Haiku's pick; confidence below 0.6 escalates one tier (model up; at Opus, effort up);
   Haiku at high/xhigh effort becomes Sonnet; then clamp to the floor, component by component. No reading: the rule
   route clamped to the floor.
4. **Setting `model_router`** `{"mode": "off"|"shadow"|"on", "until"}`, default **shadow**: compute and log, record one
   `model_router_decisions` row per routing (recommendation vs route really used), apply nothing. `on` is refused
   until 50 requests have been compared (a Haiku reading and a routing); at 50 the owner gets one hub notice. `on`
   carries an expiry (default 30 days, then shadow again). Only the owner, or the iMac AI on the owner's word, sets it.
   In `on`: the recommendation is the base of the bandit, a risky one locks the floor and skips the cost-cap downgrade.
5. **Cost per completed task.** `dispatch_outcomes` also keeps `tokens` (session tokens split like the cost),
   `reopens`, `accept_state` (the AI acceptance check of that delivery) and `task_class`. First-accepted also needs
   an acceptance check that did not fail. The bandit weighs ledger rows of the same task class higher. Report:
   MCP `get_model_router_report`, REST `GET /api/metrics/model-router` (staff): agreement, per-class hand-overs,
   first-accepted %, cost, cost per completed, tokens, reopens, acceptance pass %.
6. **iMac watcher.** `list_requests` (staff only) carries `model_route {model, effort, applied, risky}` from the
   stored reading. Applied (`on`): the watcher starts the session on that model/effort (Haiku maps to Sonnet: the iMac
   session is the lead itself); shadow: it logs `worker_model_shadow` next to its own pick. Fable and
   `RT_WORKER_MODEL` keep precedence.
7. **Main session.** `~/.claude/docs/main-orchestration.md` carries the same table so main picks agents the same way.

## Consequences

- Shadow costs about one Haiku call per request and applies nothing until the owner switches it on with 50 comparisons.
- Request text is partner-written: it can only raise the floor (keywords), never lower it; Haiku's reading can lower a
  route only where no risk signal and no floor lock exists.
- Migration 0145 must run before the Worker that reads it; a failed router read falls back to the rule route and logs
  `model_router_plan_failed` instead of breaking a dispatch.
- The router's modules sit in the golden-set import graph (routing), so the golden pass is refreshed once with the
  next deploy batch (RT-0521), not per slice.
- In `on` the cloud account is still picked for the rule route before the bandit runs; a risky recommendation above
  what that account serves is clamped by the account's own limits. The bandit's `MODEL_COST` (Opus 5x Sonnet) predates
  the 28/11 price list (2x); the report's `rec_cost_ratio` uses the new ratio. Revisit both before switching `on`.
