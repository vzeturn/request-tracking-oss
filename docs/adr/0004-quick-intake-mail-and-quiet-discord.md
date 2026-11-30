# ADR 0004 — Four-screen intake, requester e-mail, quieter Discord

Date: 2026-11-17 · Status: accepted

## Context
Partners file requests from a phone. The first form asked for five to seven long sections per type on one
scrolling page, so filing was slow and often abandoned. Requesters also had no way to learn about a reply
without opening the site, and a closed request could not be supplemented. On the owner's side, every task
and cost change wrote a message into the Discord thread, which buried the few things that need a decision.

## Decision
1. **Intake is four screens, none of which scrolls on a phone**: project + type, title + description,
   pictures + urgency, review. Only the title and the description are required (plus severity for a bug).
   The per-type sections stay as optional "more detail" fields; the description placeholder asks the same
   questions in one prompt. Editing uses the same wizard.
2. **The requester gets an e-mail on every change they did not make themselves**, through Cloudflare Email
   Sending (`send_email` binding, sender `rt@hubsite.example`): a receipt on filing, every decision, question,
   reply, delivery and content edit. Internal comments are never mailed. Routine progress (tasks, work logs,
   estimate) is batched to one mail per request per 30 minutes. All mail of a request shares one subject, so
   it threads. The mail links to the request; `/login?next=` returns there after sign-in and accepts only a
   plain path of this site.
3. **A closed request can be reopened with a note** by the partner or the owner. From accepted, rejected or
   cancelled it goes back to `submitted`, because new scope needs the owner's approval again; from
   `delivered` it still returns straight to `in_progress`.
4. **Discord shows less and does more**: the request card is four or five lines with the party it waits on;
   routine progress only refreshes the card; the thread gets one short line for status changes, replies and
   edits; owners are mentioned only when the partner acted; actions that need no note run on one tap.

## Consequences
- Requests arrive with less structure. The agent asks through "request info" when something is missing,
  which the e-mail now makes a fast round trip.
- Mail is best effort: it runs after the response and a failure is logged (`requester_mail_failed`), never
  surfaced to the person acting. Owner-direct requests have no partner address and send nothing.
- `requests.progress_mailed_at` (migration 0004) holds the progress-mail throttle.
- The `/rt` command definition changed and must be re-registered after deploy.
