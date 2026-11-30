# ADR 0010 — Requests can be drafted by talking to an assistant

Date: 2026-11-17 · Status: accepted

## Context

Partners file requests from a phone, often between tasks. Typing a full description (what, where, why, how to
check) is the slowest part, and a thin request costs a round trip of questions afterwards.

## Decision

- A conversation page (`/voice`) takes speech or text. Speech-to-text runs in the browser (Web Speech API,
  `vi-VN`): no audio leaves the device for our servers, no extra cost, no new infrastructure. Browsers without it
  fall back to typing (the phone keyboard's own dictation still works).
- Each turn sends the whole conversation to `POST /api/intake`; Claude (Sonnet 5.5 by default: interactive, cheap)
  answers with a short reply, at most two questions, and the full draft it understands, as structured output
  validated by the same rules as the form. `ready` is only true when the draft would pass form validation.
- The conversation is not stored; only the cost of each turn is (`intake_turns`), for a per-person daily limit.
- The assistant never creates the request. "Xem lại và gửi" hands the draft to the normal form at its review
  step, so the person confirms, edits and attaches files, and the existing AI pre-review still applies.
- The project list and rules are a cached prompt prefix.

## Consequences

- A server-side transcription fallback (Workers AI Whisper) for browsers without dictation is a possible next step.
- The daily limit bounds spend (about 0.01 USD a turn).
