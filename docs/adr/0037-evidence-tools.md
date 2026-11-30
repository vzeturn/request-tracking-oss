# ADR 0037 — Evidence tools for the hub's AI: delivery files and test results

Date: 2026-11-19 · Status: accepted (part 1 of RT-0193; part 2 pending)

## Context

The AI acceptance check (ADR 0029) saw only the *names* of a delivery's attachments, and the read-only inspection
console (`/mcp/inspect`, key `RT_INSPECT_TOKEN`, RT-0180) had only `request_timeline` and `ai_runs`. Deliveries kept
being sent back for "missing evidence" although screenshots were attached and tests had run (RT-0159): the pictures
were never looked at and test results existed only as a claim in prose.

## Decision

- The inspection console gets three read tools (`src/mcp/inspectEvidence.ts`):
  - `delivery_files {id}`: the request's non-draft files that are not on internal comments (id, name, type, size,
    uploader, time, comment).
  - `read_file {id, attachment_id}`: the file must belong to request `id`, not be a draft and not sit on an internal
    comment; otherwise `NOT_FOUND` with the same message as a missing file, so no cross-request probing. Pictures
    (png/jpeg/gif/webp up to 3.5 MB) come back as MCP image content; text (text/*, JSON, .log/.md/.txt/.csv) as text
    clipped to 60 KB and passed through `redact()`; anything else as its details only.
  - `test_results {id}`: the stored test report of the latest delivery and the team's verification text.
- Every call of these three writes one row to `inspect_reads` (request, tool, attachment, actor `inspect`, time) and a
  structured `inspect_read` log line. No timeline event: partners would only see noise.
- A delivery can carry an automated test report: MCP `deliver` (and `confirm_delivery`) take an optional `tests`
  object `{command, passed, failed, skipped?, failures?[≤20], ran_at?}`, validated and stored as JSON in
  `requests.test_report` (migration 0033). A new delivery without `tests` clears the previous delivery's report;
  `confirm_delivery` without `tests` keeps it.
- The acceptance check sends up to four pictures of the delivery as image blocks (same loader and caps as the
  pre-review, preferring pictures of comments posted since the work started, newest first) and the report as the
  section "## Kết quả kiểm thử tự động".

- Part 2 (2026-11-19): `role_screenshot {id, role: partner|owner, viewport?: desktop|mobile}` returns a PNG of the
  request's page `/r/<id>` as that role sees it (`src/services/roleShot.ts`). The hub takes it itself with Cloudflare
  Browser Rendering (binding `BROWSER`), signed in as a **dedicated test account** per role
  (`ai-shot-partner@test.rt.hubsite.example`, `ai-shot-owner@test.rt.hubsite.example`, `users.test_account = 1`, migration
  0036). The account gets a **capture session**: `sessions.scope_request_id` = the request, `scope_org` = its
  organisation, 3 minutes, revoked in `finally` right after the shot; the token never leaves the Worker. A test
  account can sign in no other way (`userActor` refuses it without a capture session). The API guard lets a capture
  session do only GET `/api/me`, `/api/projects`, `/api/requests/<its id>` and `/api/attachments/<a file of that
  request>`; everything else, and every write, is 403 `CAPTURE_SCOPE`. `scopedOrg` gives it only the request's
  organisation even for the owner role, and billing is hidden. Each shot is logged in `inspect_reads`
  (tool `role_screenshot`, `attachment_id` = role). Nothing is stored: the picture goes back to the caller only.

## Compliance conditions (owner approval)

VN PDPL 2025 and Decree 356/2025 (Art. 9), OWASP A01 (broken access control), ISO 27001 access logging:
read only; scoped to the one request asked for; behind the console's own key, never the agent key; every read logged.

## Out of scope

- Anything touching real users' screens, sessions or cookies.
- Reading attachments of another request (refused as not found).
- Showing the test report in the web UI.

## Consequences

The acceptor judges screenshots and real test counts, so fewer deliveries bounce for evidence that was already there.
Each accept run costs up to about 6,000 more input tokens when four pictures are attached (Haiku, ADR 0035).
