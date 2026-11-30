# ADR 0034 — Labor is measured, not guessed, and logged on acceptance

Date: 2026-11-19 · Status: accepted · Request: RT-0160

## Context

Labor (the owner's own hours) is subtracted by the SR Cost Calculator from the attended time it measures in Claude
Code transcripts, so a request's labor must never exceed what was actually measured, or the month is under-billed.
Sessions used to log labor by hand at deliver time, which meant guessed numbers, forgotten entries and, sometimes,
AI time logged as labor.

## Decision

- The watcher (`agent/labor.py`) logs labor; sessions never call `log_work` with kind `labor`.
- Measurement copies the calculator: each owner-typed prompt counts the wait since the previous event, clamped to
  1–10 minutes; watcher, cross-session, harness and subagent turns count nothing.
- A prompt belongs to the first request the session touches before the next owner prompt (RT tool call, scripted MCP
  call, watcher hand-off), otherwise the last one it touched. It counts only when its working directory is inside that
  request's project checkout, the same roots the calculator attributes by.
- Hourly, for accepted requests in the current and previous month (closed months skipped), the watcher logs measured
  minus labor already logged on that request and month, when the difference is at least 0.05 h. Entries are marked
  with the machine, so a second machine only tops up its own measurement.

## Consequences

- Per project and month, logged labor ≤ measured attended time, so the calculator's "measured − logged" never goes
  negative and nothing is billed twice.
- Work on a request that was never accepted is not logged as labor; it stays in the calculator's general attended time.
- The rule "Không tự ghi công" is in the watcher's hand-off text; `handover_project` remains the session's last step.
