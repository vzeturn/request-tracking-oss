# ADR 0021 — Investigation updates for incidents; the AI thinks before it answers

Date: 2026-11-18 · Status: accepted

## Context
When an incident needs investigating, the requester (Acme) has a customer waiting. They need to hear early what was
found, what to do meanwhile and when it should be fixed, in words they can forward as they are, not only at
delivery. The owner also asked for more capability from the AI on RT: the most modern setup available.

## Decision
- **Investigation updates** (`services/investigation.ts`, table `investigations`, `POST /api/requests/:id/investigation`,
  MCP `report_findings`, staff only, while the request is approved, in progress or waiting for information). An update has a stage
  (`investigating`, `identified`, `fixing`, `monitoring`), findings, impact, a workaround, a message for the customer
  and an ETA (ISO instant, ahead, within 90 days). It is kept as history, e-mailed to the requester at once, posted on
  Discord, logged in the history, and its ETA becomes the planned date held by hand (the scheduler does not move it).
- The request page shows a "Cập nhật điều tra" card to everyone: stage, ETA (flagged when it has passed while the
  work is still open), findings, impact, workaround, and the customer message with a copy button; earlier updates fold
  away. The owner can post from the card; project sessions post through MCP.
- MCP instructions: for a bug or outage, call `report_findings` as soon as something is known and again whenever the
  stage changes or the ETA moves; realistic ETA, honest when it slips.
- **AI capability:** the pre-review runs with adaptive thinking at `high` effort (`TRIAGE_EFFORT` sets low…max),
  32k max tokens and a 5-minute timeout (it runs from the scheduled job). The document splitter thinks at high effort;
  the intake assistant thinks at medium effort so a conversation turn stays quick.

## Consequences
- Requesters get one consistent, forwardable status for incidents with a time attached; the ETA is visible and
  accountable.
- Thinking raises the cost per pre-review (more output tokens). The monthly cap `TRIAGE_MONTHLY_USD` still stops the
  pre-review when reached; the spend is visible on the AI metrics page.
