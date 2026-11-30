# ADR 0135: Bandit routing on top of routeWork() (RT-1045)

## Context
`routeWork()` (ADR 0103) picks model and effort from rules. The outcome ledger (ADR 0131, RT-1043) now shows what each route
cost and whether it was accepted, so the router can learn instead of staying open loop. Metric: cost per first-time-accepted
request (lower is better).

## Decision
- `src/services/banditRouter.ts`: a contextual bandit (Thompson sampling) chooses the implementer's model and effort per
  dispatch. Called by `routeAndRecord` after the rule route and the elevated-risk reviewer are known; the tier, the reviewer
  and the gates stay the rule's.
- **The rule route is the floor.** `floorLocked()` (workRouting.ts) lists explicitly what locks it: tiers hard/critical/frontier,
  money/security text (CRITICAL), the wider SENSITIVE words (security, auth, token, password, permission, tiền, giá, lương...) or legal text in title or description, any risk the pre-review wrote, a compliance concern, an investigation, a critical/blocker
  bug or incident, a reviewer the rule already raised, an elevated-risk project. Locked: arms are only model >= rule model and
  effort >= rule effort (Fable only when the rule is already Fable). Open (plain light/standard work): Haiku..Opus, any effort
  (Haiku at low/medium).
- **Only models the dispatching account has a lane for**: an arm is allowed only when `accountTakes(modelsOf(account), arm + reviewer)`.
  The account is `requests.claim_account` (set by the dispatch claim). No known account or no allowed arm: the bandit stands
  aside and the rule route is used (the decision is still recorded, mode `rule`).
- **Context** = (project, request type, pre-review tier, module). Stored per decision in `bandit_decisions` (migration 0122,
  idempotent). Module = first two folders of the first path of the request's declared scope (empty until declared). A ledger row
  counts for a context by relevance: same route tier 0.2, same project +0.3, same type +0.2, same pre-review tier +0.15, same
  module +0.15; rows from before the bandit have no type/module and count for the rest only.
- **Score per arm** = cost per attempt / chance of first-time acceptance. First-time accepted = `delivered`, no failed review
  round, not reopened (`isFirstAccepted`). Acceptance ~ Beta(prior + accepted, prior + not accepted), the prior worth 4
  attempts (0.6 for the rule's arm, lower for weaker arms, higher for stronger); cost = weighted mean shrunk (2 attempts) toward
  a price prior (relative list prices x effort) scaled by what the ledger shows a unit of price costs. Thompson samples
  the acceptance only; the cost per attempt is the mean (not sampled). The draw picks the lowest score among the rule's arm and
  the arms with at least 5 weighted ledger attempts (`MIN_OBSERVATIONS`), so with no evidence the rule's arm stands and the
  price prior alone never moves work; arms below that are tried only by exploration. With probability `bandit.explore` a random allowed arm is tried instead.
- **Learning rows**: only decided and measured. Open and parked rows are not results; a delivery counts only after 6 h
  (`REWORK_GRACE_MS`) so a reopen can still flag it; a row with cost 0 (usage link not landed yet) is unmeasured and never
  counted as free, on the learning side and in the report.
- **Every decision writes the per-arm scores** into `route.reason` (`est` = expected cost per first-accepted request, `draw` = the
  sample the choice was made by, `n` = weighted attempts) and a row into `bandit_decisions`.
- Settings (runtime, `settings` table): `bandit.enabled` (unset = on; `false`/`0`/`off` = exactly the rule route, nothing written),
  `bandit.explore` (0..1, unset = 0.1; validated on write, an unreadable stored value is logged and falls back to the default; an
  unreadable `bandit.enabled` falls back to off), `bandit.started_at` (stamped once, the first time the bandit is on, also by a
  decision that stands aside). MCP `set_bandit_routing` (owner, or iMac AI on the owner's word) changes the first two.
- Report: MCP `get_bandit_report` (staff): cost per first-accepted request by model: `before` = granted before `bandit.started_at`; `after` = only hand-overs the
  bandit itself chose (latest decision for the request has mode thompson or explore), so rule-route, locked and bandit-off hand-overs do not
  dilute it. It settles the ledger (refreshOutcomes) before reading. Also unmeasured and pending counts and decisions by mode.

## Consequences
- A failure to read the ledger or write a decision is logged (`bandit_route_failed`, `bandit_decision_unrecorded`) and the rule
  route is used; routing never breaks a dispatch.
- Default is on with 10% exploration (owner's criterion: the bandit chooses on prod); the off switch is `set_bandit_routing`.
