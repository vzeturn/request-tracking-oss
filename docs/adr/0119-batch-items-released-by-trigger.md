# ADR 0119: Batch items are released by a database trigger when their request closes

- Status: accepted (2026-11-24, RT-0934)

## Context

`batch_items.active = 1` means a cloud batch still holds the request. Dispatch, the health job and batch liveness read
it. Request status is written from many places (`workflow.ts` act/deliver, `merge.ts`, `needsInfoSweep.ts`, ...), and
none of them released the item, so items of accepted and cancelled requests stayed active (437 on prod, 2026-11-24).
Patching each writer leaves the next new writer to forget again.

## Decision

- Migration 0110 adds the trigger `batch_items_release_on_close`: when `requests.status` changes to anything other
  than `approved` or `in_progress`, the request's active batch items get `active = 0` and `released_at` (ISO UTC).
- The same migration backfills the items already left behind. Nothing is deleted.
- This is the first trigger in the schema; it is kept to this one invariant. Business rules stay in TypeScript.

## Consequences

- Every status writer, including future ones, keeps batch items consistent without extra code.
- Reopening a request does not re-activate an old item; dispatch creates a new batch item when it hands it out again.
