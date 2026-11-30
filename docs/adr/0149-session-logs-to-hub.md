# ADR 0149: Session logs flow to the hub; repeated failures become requests (RT-1304)

- Status: accepted (2026-11-26). Extends ADR 0045 (standby cloud routine), ADR 0061 (lead.sh), RT-1165 (typed session
  failures and the safe mode) and ADR 0134 (daily sweep that files one request per cause).

## Context
- A routine session reported only typed preflight failures (`session_failures`). What happened inside it (auto-mode
  classifier denials, tool errors, API errors) never reached the hub, and a session denied on its very first command
  never called the hub at all. On 2026-11-26 one account had every wake denied "[Undermining Oversight]" for hours and
  the hub only saw a "silent" account.
- Owner (2026-11-26): logs must always reach the hub so the hub AI analyses them, opens requests that fix causes for
  good, and the whole system gains knowledge.

## Decision
- **One table**: `session_logs` (migration 0136): one digest per report with account, source (`lead` | `collector` |
  `hub`), session_ref, request_code, outcome (`ok` | `denied` | `error` | `silent`), denial and error counts, a JSON
  array of signals and a summary. A signal is `{kind, subject, detail}`: kind `auto_mode_block` | `tool_error` |
  `api_error` | `hub_error` | `no_callback`; subject is a NAME (classifier reason, tool, HTTP status, door). The
  RT-1165 hygiene applies: a token-looking subject is refused, long tokens are cut, `VAR=value` values become `***`;
  at most 20 signals and 2000 summary characters. An `auto_mode_block` also writes a `session_failures` row, so the
  safe mode keeps working.
- **Three doors**: `/mcp/dispatch` mode `session_log` (the account's dispatch token; lead.sh); MCP
  `ingest_session_log` (owner or iMac AI: digests of routine run logs collected outside the session); and the hub
  itself, which writes a `silent` row (signal `no_callback`) whenever it cools an account whose wake went unanswered.
  RT-1332: the signal detail starts with the kind of the oldest unanswered wake (`work` or `measure_probe`, kept in
  `standby_unanswered_kind_<account>`); an unanswered measure probe's summary points at the general routine's saved
  prompt (`routine-prompt.txt`) and the account's usage, the two causes seen.
- **lead.sh** `push_session_log` reads the newest Claude Code transcript (modified in the last 6 hours) from a saved
  offset and posts one digest when it finds denials, tool errors or API errors, and an `ok` digest at the final stop
  when nothing went wrong. 10 s cap; any error is one stderr line; it never sends tool output bodies or file contents.
- **Daily analysis** (`session_log_sweep`, once per Vietnam day): signals of the last 24 h grouped by (kind, subject);
  a group seen `session_log_rt_threshold` times (default 3) files one approved high-priority bug on request-tracking
  (origin `session-log`, origin_key `session-log:<kind>:<subject>`), never twice while one is open.
- **Read side**: `routine_metrics` carries `session_logs` (outcome per account, signals per kind, top subjects).

## Consequences
- A failure inside a session is visible within one lead.sh run; a repeated one becomes a request within a day.
- A session that never runs lead.sh is covered by the hub's `silent` row and by the iMac collector.
- The lesson book (ADR for RT-0507) is not written by the sweep: its `lessons` rows need an event, a request and a
  source limited by a CHECK to reopen/sendback/health_fix; a hub-authored lesson needs a table rebuild, left for later.
  The filed request carries the knowledge until then.
