# ADR 0017 — The pre-review classifies and prioritises, the queue schedules, and RT knows each codebase

Date: 2026-11-18 · Status: accepted · Extends ADR 0009

## Context
The pre-review (ADR 0009) only advised: type, priority and estimate stayed whatever the requester picked, and the
planned delivery date was left empty unless a session set it. It also judged each request from the request text and
a few lines about the project, so its advice on unfamiliar products was generic. The owner asked for the AI to
recognise what a request is, set its priority and schedule it, with a full and current understanding of each project.

## Decision
- **Apply, don't advise.** When a reading succeeds, the verdict's type, priority, bug severity (new field
  `suggested_severity`) and estimate (only if none is set) are written to the request at once, while it is
  `submitted`, `needs_info` or `approved`. The write is guarded by `updated_at` (a request edited meanwhile is left
  alone) and does not bump it, so it does not trigger another reading. An `ai_classified` event records what changed;
  the owner can still change anything by hand. `TRIAGE_AUTO_APPLY=0` turns this off.
- **Schedule.** A cron job (`replan`, every 5 minutes) lays all open requests on one calendar: in progress first, then
  priority, the requester's wished date, arrival. Remaining hours = estimate (person, else AI, else 4) minus labor and
  design already logged; `PLAN_HOURS_PER_DAY` (default 6) per working day, Monday to Saturday, Vietnam time. The
  planned date is the day the last hour lands. `requests.planned_by` says who set it: the scheduler only moves dates it
  set (`ai`); a date set by a person or a session (`manual`) stays, but still takes its place in the queue.
- **Project knowledge** (`project_knowledge`, migration 0019), staff-only, never shown to partners:
  - `snapshot` — pushed by the watcher (`agent/knowledge.py`) at most hourly, only when a repository's HEAD moved:
    CLAUDE.md, README, latest CHANGELOG, ADR titles, a two-level tree and the last 40 commits; secret-looking strings
    and home paths are redacted, capped at 28k characters.
  - `summary` — curated by the project's own sessions through MCP `update_project_knowledge` (≤ 8k characters): what the
    product does, modules, business rules, who uses it. MCP instructions ask sessions to refresh it when these change.
  - Both go into the pre-review prompt, which must still never reveal paths, machine names or internal names.

## Consequences
New requests arrive already classified and dated; the owner reviews instead of filling fields. Dates move as the queue
changes, which is the point, but a promise made by hand never moves. The prompt grows by up to ~32k characters per
reading (Haiku, cached shared block), a small cost against far better-grounded advice. Snapshots come from whatever
branch each checkout is on; a summary written by the project session is the authoritative description.
