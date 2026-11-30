# 0011 — Discord updates as a digest with a next step

Status: accepted (2026-11-18)

## Context
Thread updates carried the agent's free text cut at 700 characters, so they ended mid-sentence, hid the result
and never said whether the owner had to do anything.

## Decision
Every thread update is: headline, a 1–2 sentence summary, one line "Việc của bạn" (derived from the request's
state, not from the AI) or an explicit "no action needed", and buttons (the same as the card) when the owner is
called, otherwise a link to the web. Updates over 220 characters are summarised by Haiku 5.5; on failure or with
`BRIEF_OFF=1` whole sentences from the start are used. The full text stays on the web page.

## Consequences
One small Haiku call per long update (cents per month). The "what to do" line is deterministic, so the AI cannot
invent an action. Agents are told in tool descriptions to put the outcome first.
