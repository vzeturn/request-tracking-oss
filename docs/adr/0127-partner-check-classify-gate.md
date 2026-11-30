# ADR 0127: Classify partner_check steps and gate deliver on registered verifiers

- Status: accepted (2026-11-24, RT-1050 slices B+C). Builds on ADR 0124.

## Decision

- `src/services/partnerGroups.ts` splits a partner_check into steps and classifies each into group 1-8 by accent-folded
  keyword rules. Steps about signatures, legal, contracts, business decisions or personal accounts are group 0 (person only).
- `deliver` and `confirm_delivery` call `assertNoAutoCheckable`: if a step falls in a group that has a verifier registered
  for the request's project, the call is refused with 409 `AUTO_CHECKABLE`, listing the verifier(s), how to invoke them and
  the evidence they return. The agent runs the verifier, writes the evidence into `verification` and delivers without
  partner_check, which closes the request.
- Verifiers of other projects do not gate. With no verifier registered nothing changes.

## Not in this slice

Running verifiers from the hub itself (D/E/F/G) are separate slices.

## Follow-up

`classifyPartnerCheck` in partnerCheckReport.ts (RT-1048, ADR 0126) is a second, coarser classifier of whole texts; unify it with `classifySteps` in a later slice.
