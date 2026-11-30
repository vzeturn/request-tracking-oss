# 0140 — Project map, freshness and weekly self-assessment (RT-1166)

Status: accepted, 2026-11-25.

## Context
The hub classifies and briefs requests from a free-text project summary (ADR 0017). Nothing measured whether that
knowledge was fresh or right, and nothing described how projects connect (PMS, PadOrder, dl-agent, EINV, Check-in,
Membership, SPA: hosts, databases, MCP channels, keys, data flows).

## Decision
1. **Project map** (`project_maps`, migration 0129): a structured, versioned JSON map per project: modules, tables, APIs,
   MCP tools, hosts, key names only, two-way links with other projects, sensitive (money/data) areas and a standard question
   set. Project sessions write it from the code and the handover with `update_project_map`; `get_project_map` reads it.
2. **Freshness** (`freshness`): stale when older than 7 days, or when the repository HEAD the hub snapshotted moved and the
   map is older than 2 days. Missing is its own state.
3. **Coverage** (`gradeMap`): 50% structure (six required sections filled) + 50% standard questions. A question counts only
   when every expected term is in the map **and** in the repository snapshot, so a map cannot score by quoting itself.
4. **Brief**: the lean cloud brief loads the request's own map digest and a few lines of each linked project (`mapExcerpt`).
5. **Weekly self-assessment** (`selfAssess`, cron job `self_assess`): once per ISO week, every active project with a
   repository is scored on 100 points (freshness 30, coverage 40, links 15, sensitive areas 5, handover discipline 10) and
   stored in `project_scorecards`. A missing/stale map files a "Làm mới bản đồ dự án" request, otherwise a score under 90
   files one request for the weakest dimension. Bounds: at most 8 such requests open at once, one per project per week,
   duplicates refused, none while paused (`self_assess_paused` = 1 or the autonomy pause). Stopped projects are skipped.
   No model call runs in the cron; sessions do the work on the filed requests.

## Consequences
- Maps are only as true as the snapshot terms they are checked against; a deeper check stays with the filed sessions.
- The Worker cannot commit to the repository, so the per-project line in `docs/QUALITY_SCORECARD.md` is written by the
  session that works the filed request; the hub's own numbers live in `project_scorecards`.
- Handover discipline is measured (summary newer than the last accepted request), not blocked.
