# ADR 0062: Live updates over Server-Sent Events from one Durable Object

Date: 2026-11-20 · Status: accepted · Request: RT-0366 (L1)

## Context
A request page showed what it loaded and nothing after: when the AI, the owner or the partner changed a request in
another window, the page stayed stale until someone reloaded it. The owner asked that two windows on the same request
see each other's changes within 3 seconds, and that the request list update the same way. Workers are stateless and
spread over many isolates, so a change made in one cannot reach a page held open by another without a meeting point.

## Decision
- One Durable Object class `LiveHub` (`src/live/hub.ts`, binding `LIVE`, migration tag `v1`) with a single named
  instance (`live`). It holds every open page as an SSE stream (a `TransformStream` writer) and filters each event by
  organisation and request. One instance is enough at the hub's scale; filtering is a set walk.
- `GET /api/live` (list) and `GET /api/live?request=<id>` (one request) sit behind the normal session auth of `/api`.
  A request must be visible to the caller (`loadRow`); the caller's scope is `scopedOrg` (`*` for staff). Capture
  sessions are refused like any door not on their list.
- An event carries only `{type, request_id, code, at, actor_name, actor_id}`, never titles or bodies. `actor_id` is
  opaque (first 16 hex of SHA-256 of `rt-live:<actor id>`): a page derives its own from its e-mail to skip its own
  changes, and no e-mail travels with the event. Pages refetch through the
  normal authorised API, so the stream cannot leak content. Partners hear only their own organisation's events, and an
  internal comment is announced to staff pages only. The coding agent and the hub's AI assistants (`ai:*` actors) are named "AI".
- `notify()` (actions, comments, tasks, waiting, progress, content, delivery, and the AI decisions made through `act()`)
  defers a publish to the hub. The AI pre-review (`runTriage`) also publishes once per reading, after its
  classification (`applyVerdict`) and decisions, since the card and classification change without `notify()`. A failed publish is logged as `live_publish_failed` and never fails the action.
- A comment heartbeat every 25 seconds keeps proxies from closing idle streams and finds pages that left; a failed
  write drops the page, and so does a page that left more than 100 chunks unread. Each stream is closed after one
  hour; the browser reconnects through the Worker, so the session is checked again and a revoked one stops hearing. The browser reconnects on its own (`retry: 3000`); a refused stream is retried with a growing
  pause up to a minute, and a page that reconnects reads its data again once.
- The web hook `useLive` invalidates the request and list queries and shows a polite toast "<tên> vừa cập nhật"
  (not for one's own changes, recognised by `actor_id`; at most one per 4 seconds).

## Consequences
- A held SSE stream keeps the instance in memory, so the WebSocket hibernation API brings nothing here; cost grows with
  open pages, not with changes. Should that matter, the hub can split by organisation (`idFromName('org:<org>')`)
  without changing the event or the endpoint.
- Changes that pass through neither `notify()` nor the pre-review publish (the session hand-off note, kept for the team
  only) do not refresh pages.
- Without the `LIVE` binding (unit tests, a deploy without the Durable Object) the endpoint answers 503 and pages work
  as before, polling nothing.
