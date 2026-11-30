# ADR 0154: Acceptance form with one field per item, and evidence the hub gathers itself

- Status: accepted (2026-11-28, RT-1440). Builds on ADR 0015 (acceptance by time), ADR 0029 (AI acceptance check) and the
  acceptance gates of RT-1418 / RT-1419 (`accept_ai_gate`, `partner_check_gate`).

## Context

Accepting a delivery was one free-text note. The gates added on 27/11 need specific facts in it (a reason per AI line
still open, who checked the on-site part), so requesters guessed what to type and were refused with an error. The facts
that prove a delivery (PR or commit, deploy, post-release watch, tests, work log, AI check) already sit in the hub, but a
person had to restate them and nothing accepted a request on them.

## Decision

- **Form, one field per item.** `GET /requests/:id/accept-form` (`src/services/acceptForm.ts`, access checked, only for a
  `delivered` request, stores nothing) returns the criteria, the place named in the verification ("Nơi kiểm tra: …"), the
  open AI lines and whether the check gave no verdict (only while `accept_ai_gate` is not off), the pending
  `partner_check` (only while `partner_check_gate` is not off), the gate modes, the minimum reason length and the live
  evidence. The web `AcceptDialog` asks: the place (prefilled), a "met" tick and an optional note per criterion, a reason per
  open AI line, a reason when there is no verdict, the on-site confirmation, screenshots (draft uploads attached on send)
  and other notes. "Kiểm tra lại" lists what is missing and links each item to its field; only gates in `refuse` mode
  require their fields. A criterion not met is not accepted: the requester sends the request back instead.
- **Same rules on both sides.** The form sends `waivers`, `waiver_reason`, `partner_confirmation` and `attachment_ids` as
  their own fields to the existing accept action; the server gates are unchanged and still decide. The rules of the form
  are pure (`web/src/pages/detail/acceptForm.ts`) and tested against the server.
- **Evidence gathered by the hub.** `src/services/autoEvidence.ts` builds six items for the current delivery: code (PR or
  commit named in the delivery or carried by a deploy), deploy (signed deploy bundle linked to the request), canary (the
  post-release watch of that deploy), tests (`test_report`), work log, and the AI check of the current delivery. Deploys and
  watches from before the last reopen do not count. Code, deploy, canary and tests are "not needed" for work that ships no
  code (types other than bug, change, feature). States: ok, pending, failed, missing, na; complete when every item is ok or
  na. One snapshot per request (`auto_evidence`, migration 0139, upsert) is shown on the detail page and returned by
  `get_request` as `auto_evidence`; an `auto_evidence` event (minor) is logged only when the delivery or an item's state
  changes.
- **Acceptance on complete evidence.** Each auto-accept round gathers the evidence of every waiting delivery. When it is
  complete, no gate holds the request (`systemAcceptBlock`) and the requester's side has not written publicly since the
  delivery, the request is accepted at once by `system:auto-accept`, with a note listing every item, and an
  `auto_accept_evidence` event. Setting `auto_accept_evidence` = `off` stops this (evidence is still gathered); the time
  rule of ADR 0015 applies either way. A failure to gather evidence is logged (`auto_evidence_failed`) and the time rule
  still runs.

## Consequences

- Requesters see what the accept needs before they send it, and fewer accepts are refused by a gate.
- A delivery with full proof closes in the next round instead of waiting days; the partner can still reopen it.
- Deliveries without a deploy bundle or test report never close on evidence: the team has to record them (deploy_log,
  test_report, log_work) to get the fast path.
- MCP accept and confirm tools are unchanged: they still send a free-text note and the server gates still apply.
