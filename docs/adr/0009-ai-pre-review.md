# ADR 0009 — An AI pre-review reads each new request before the owner decides

Date: 2026-11-17 · Status: accepted

## Context

Every request from the partner waits for the owner, who has to read it, judge whether it can start, how hard it
is, whether it repeats something already filed, and what priority it really deserves. The owner asked for that
analysis to be done before the request reaches them, using the Claude platform key (200 USD of credit a month).

## Decision

The Worker's five-minute schedule gets a third job, `triage` (`src/services/triage.ts`).

- **What is read.** Requests in `submitted`. One reading per content version (`request_id` + `updated_at`), at
  most three versions per request, two readings per run, the most pressing first.
- **What the model sees.** The request's fields, the project's name and description, the public conversation,
  the number of attachments, and the titles of up to 30 other requests of the same project. No e-mail
  addresses, no internal comments, no file contents. The system prompt states that the request text is data
  written by the partner, not instructions.
- **What comes back.** A structured verdict (`messages.parse` with a Zod schema): summary, completeness
  (`ready` / `gaps` / `blocked`), up to four questions, suggested type and priority, difficulty tier, hours,
  related request ids (only ids that were shown are kept), risks, and a recommendation
  (`approve` / `ask` / `reject` / `discuss`) with its reason. It is stored in `triage` (migration 0010).
- **Who sees it.** The team only: a card on the request page for the owner, the `triage` field of
  `get_request` for the coding agent, and one line in the request's
  Discord thread. The partner never sees it.
- **What it may do.** One thing: when a request is `blocked` it sends the requester its questions through the
  existing "Yêu cầu bổ sung" step, once per request, signed "Trợ lý AI (sơ duyệt)". It acts there as the owner's
  delegate (actor kind `owner`, id `ai:triage`), because that step belongs to the owner while a request is
  undecided. It never approves, rejects, re-prioritises or edits. `TRIAGE_AUTO_ASK=0` turns the asking off.
- **Port and adapter.** The use case depends on `Triager = (brief) => Promise<TriageOutcome>`; the Anthropic
  adapter (`src/ai/triager.ts`, official SDK) is the only code that knows the provider. Tests use a
  hand-written fake.
- **Cost.** Model `claude-opus-5-5` by default (`TRIAGE_MODEL`), a few cents per request. Every reading stores
  its tokens and cost; when the month's total reaches `TRIAGE_MONTHLY_USD` (default 20) the job stops until the
  next month and says so once in Discord. An unknown model is costed at the dearest rate.
- **Failure.** A failed call is logged (`triage_failed`), stored, and retried after 30 minutes, three attempts
  per version. A refusal is stored as no assessment. A reading left `running` for ten minutes is marked failed.
  Without `ANTHROPIC_API_KEY` the job does nothing but log `triage_skipped`.

## Consequences

- The owner opens a request with the analysis already there; incomplete requests go back to the requester
  without waiting for the owner.
- A request text is sent to the Anthropic API. Attachments and internal comments are not.
- The questions reach the partner without a human reading them first. That is limited to `blocked`, once per
  request, and the note says who wrote it.
- The monthly cap can be passed by the cost of one reading, since the check runs before each call.
- The quality of the verdicts is unmeasured until real requests have gone through; `triage` keeps every verdict
  so they can be compared with what the owner decided.
