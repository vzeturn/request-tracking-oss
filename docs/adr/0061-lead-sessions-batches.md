# ADR 0061: Lead sessions work a batch of requests with an independent review

Date: 2026-11-20 · Status: accepted · Request: RT-0362

## Context
Each cloud session took one request (ADR 0045, 0059): it planned, coded, checked and delivered alone, with no second
look before delivery and no record of how good the work was. The owner asked for the modern pattern: one session that
handles several requests, hands each to a subagent, and controls, reviews and confirms the work.

## Decision
- `/mcp/dispatch` with `{"mode":"batch"}` grants a lead session a batch: up to `BATCH_SIZE` (3) requests of one
  project that do not conflict — none waits on another (`waiting_blocked_by`) and their last declared file scopes
  (`work_scopes`) do not overlap. Tables `dispatch_batches` and `batch_items` (migration 0055) record it.
- Control stays per request: each request gets its own claim, lease and cloud pass, exactly as a single dispatch. A
  call through any pass of the batch extends the claims of all active siblings (the lead works them in turn). The
  dispatcher's session count treats a batch as one session.
- The lead brief requires: plan and `declare_scope` per request; one implementer subagent per request in its own git
  worktree (branch `cloud/<code>`); an independent reviewer (not the implementer) checks the diff against the acceptance
  criteria; each round is recorded with `record_review` (verdict, round, reviewer, findings); at most 3 rounds, then
  the request is parked for the owner; delivery only after a passing round.
- The hub enforces the last step: `deliver` on a request of an active batch is refused until its last review passed.
- The 30-minute self-check (ADR 0060) gains two probes: `batch_stuck` (no pass of the batch used for 60 minutes →
  every request goes back to the queue and leaves the batch) and `batch_item_idle` (the lead is alive but has not
  touched one request for 2 hours since the grant → that request goes back). A silent single request in a live batch
  is no longer reported as `cloud_session_dead`.
- The AI metrics page shows review results over the window: requests reviewed, passed, passed on the first round and
  average rounds, overall and per project (`request_reviews`).

## Consequences
- Single dispatch keeps working: the routine chooses the mode, so the change is reversible by its prompt alone.
- A batch's requests share one session's context; a slow request delays its siblings, which the idle probe bounds.
- Review data is self-reported by the lead session through its passes; the reviewer's independence is enforced by the
  brief, not by the hub.
