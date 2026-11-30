# ADR 0074: Lesson book from rework events, fix filed at three repeats

Date: 2026-11-21 · Status: accepted · Request: RT-0507 · Related: ADR 0070, ADR 0072

## Context
Reopens, AI acceptance send-backs and health-check stall fixes repeat for the same reasons (missing screenshots,
delivery without verification, stale claims), but nothing recorded why, so the same mistake cost a round-trip again.

## Decision
- A `lessons` cron job (every 5 minutes, paused with autonomy) reads `events` after the cursor setting
  `lessons_cursor` (`action:reopen`, `health_fix`; first run backfills 72 hours), 20 per run.
- One cheap structured call per event (`lessons` job, tier cheap / `HEALTH_MODEL`) writes `pattern`, `title`,
  `cause`, `rule`, `target` (rule | brief | health_check | code). Known pattern slugs of the project are listed so the
  model reuses them. Reopen notes and titles are framed as untrusted data (ADR 0072). An unreadable answer is stored as
  `unclassified` and never retried. A health fix with a wording already learned reuses that lesson with no call.
- Cost guard: at most 60 calls per Vietnam day plus the hub's daily budget for kind `lesson`; when either is hit, the
  run stops and the events wait (cursor not moved). Usage is recorded as `ai_usage.kind = 'lesson'`.
- `lesson_patterns.hits` counts distinct requests. At 3 hits the hub files one fix request through `fileProposal`
  (`ai_grant`, pre-review approves unless destructive): on `request-tracking` for rule/brief/health_check, on the
  project for code. `fix_request_id` stops a second filing.
- Surfacing: `get_request` returns `project_lessons` (top 5 patterns with their rule), the cloud brief summary appends
  them, and the owner sees the book in Chỉ số → Bài học (`GET /api/metrics/lessons`).

## Consequences
- Weekly cost at today's volume (~90 events) is a few cents on Haiku; the cap bounds the worst case.
- Pattern quality depends on the model reusing slugs; `unclassified` lessons never file fixes.

## Amendment (2026-11-21, after the first production run)

The first backfill showed the same cause ("delivered without acceptance evidence") on three projects, each counted once per project, so the
repeat never fired. Patterns now have a scope: a `code` pattern belongs to its project; a `rule`, `brief` or `health_check` pattern is the
hub's and counts distinct requests across every project (`lesson_patterns.project_id = 'request-tracking'`). The model sees the hub's
known patterns as well as the project's, so the same cause gets the same slug. The daily call cap goes from 60 to 100 to absorb a backfill.
