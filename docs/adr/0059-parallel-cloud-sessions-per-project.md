# ADR 0059: Parallel cloud sessions in one project, kept apart by declared file scopes

Date: 2026-11-20 · Status: accepted · Request: RT-0354

## Context
Since RT-0281 the hub woke at most one cloud session per project, so requests of a busy project (the DS Acme console
wave, PadOrder) queued behind each other while the session cap had room. The owner asked to lift that limit, provided
parallel work does not conflict.

## Decision
- Up to `SESSIONS_PER_PROJECT` (3; 4 since 2026-11-21) cloud sessions per project, still `MAX_CLOUD_SESSIONS` (6; 12 since 2026-11-21) in all. A session counts
  while its pass reported in the last 30 minutes and the cloud still holds its request in progress.
- The cron wakes one session per waiting request while its project has a free slot; candidates are ordered by priority,
  then by how many sessions the project already has, so new sessions spread over projects.
- Before its first edit a session calls `declare_scope` with the repo-relative files and folders it will change.
  Paths conflict when one equals or contains the other (`CHANGELOG.md` never conflicts). Both sides write their scope
  first and compare after; the later declaration yields, so two sessions declaring at once never both go on.
- The yielding request waits on the hub with the sibling as blocker (note prefix `[chờ phiên song song]`), loses its
  claim, pass and scope, and becomes a due schedule again when the sibling is delivered or cancelled (same path as a
  hub capability wait, fixed in 1.83.3).
- Sessions rebase on the default branch before pushing; merges stay PR-by-PR.

## Consequences
- More throughput per project at the same total cap. A session that edits outside its declared scope is not stopped by
  the hub; the brief requires staying inside it and git catches what slips through at rebase.
- A sibling that waits on the owner for days keeps its files locked; that is intended, its PR is still open.
