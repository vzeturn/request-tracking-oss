# ADR 0068: Acceptance check reuses a verdict on unchanged evidence, reads cheap first, caches its prefix

Date: 2026-11-21 · Status: accepted · Request: RT-0394

## Context
The AI acceptance check was 57 % of the hub's AI spend. Of 30 checks in one week, 16 were reruns on evidence that had
not changed (the request was delivered again, or the owner pressed re-run) and returned the same "missing evidence"
verdict as before. A routine request was read on the cheap tier and a hard one always on the strong tier (ADR 0064),
and every reading re-sent the whole prompt at full price although the request's own text never changes.

## Decision
- **Evidence fingerprint** (`src/services/acceptFingerprint.ts`): SHA-256 of the delivery fields (title, description,
  expected behaviour, acceptance criteria, solution, result, verification, partner check, test report), the visible
  attachments (`id, filename, content_type, size`) and the visible comments (`id, body`). `delivered_at` is not part of
  it, so an identical redelivery hashes the same. What the checker wrote itself is excluded: its comments (author
  `ACCEPTOR.name`, which covers the verdict table and the send-back note of `applyVerdict`) and its evidence files
  (`uploaded_by = ACCEPTOR.id`). `deliver` writes no automatic comment; a note given with a delivery is the team's own
  comment and counts as a change.
- **Reuse**: after claiming its row, a non-dry check looks up the latest finished row of the request (`pass`,
  `missing_evidence`, `fail`) with the same `evidence_hash` and a stored `verdict_json`. Found: no AI call, no usage row,
  no new evidence file; the earlier verdict is posted with a line naming the earlier check and the reason, applied
  exactly like a fresh one (`applyVerdict`), and the row records `reused_from`. An owner re-run reuses too unless it
  sends `force: true`; a dry run never reuses and never writes a row. Rows from before this change have no
  `verdict_json`, so the first check after deploy calls the AI.
- **Cheap first**: round 1 always runs on `acceptCheck.simple`. Each criterion carries `clear` (false = ambiguous or
  unsure). Round 2 on `acceptCheck.complex` runs when round 1 gave no verdict (`unreadable`), a criterion is not clear
  (`ambiguous: …`), or the request is hard and round 1 passed (`hard_pass`, because a pass closes requests). Round 2's
  verdict replaces round 1's. `ACCEPT_MODEL` (set to Sonnet in production since ADR 0035) now names only the round-2
  model; round 1 is overridden by the new `ACCEPT_CHEAP_MODEL`. Before this change `ACCEPT_MODEL` applied to both
  kinds, which would have kept every round on Sonnet. If the budget downgrades the strong route, or the strong model
  equals the cheap one, round 1 stands and the reason is recorded with a suffix. Overall derivation, routing and
  `applyVerdict` are unchanged; `clear` only drives escalation.
- **Cacheable prefix**: the system prompt is a `cache_control: ephemeral, ttl 1h` block; the request's stable part (title,
  description, expected behaviour, criteria) is the first user block with `cache_control: ephemeral`; delivery, tests,
  files and comments follow uncached, then images.
- **Record**: `accept_checks` gains `evidence_hash`, `verdict_json`, `reused_from`, `first_model`, `escalation`
  (migration 0069). The evidence file and `accept_check_done` log name the models and why it escalated.
- **Measure**: the weekly scorecard adds the acceptance cache line (hits / readings, tokens, USD saved) and the reruns
  that called the AI against those that kept a verdict.

## Consequences
- A redelivery or re-run with nothing new costs nothing and cannot flip a verdict by sampling noise; to force a new
  reading the owner re-runs with `force`.
- A change that is not in the fingerprint (for example only the project's console state) does not trigger a new
  reading; that is the intended trade for the saved reruns.
- Routine requests that read clearly cost one cheap call; ambiguous or hard ones pay for both rounds (more than before
  for a hard request that passes, less for everything else). The scorecard shows whether the net is a saving.
- The first check after deploy always calls the AI.
