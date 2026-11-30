# Personal data in RT

Legal basis: Luật Bảo vệ dữ liệu cá nhân 91/2025/QH15 (in force 2026-01-01) and Nghị định 356/2025/NĐ-CP. The repo's summary
of both is in `src/compliance/standards.ts` (entries `vn-pdpl-2025`, `vn-nd-356-2025`). Nghị định 13/2023/NĐ-CP no longer applies.

## What RT keeps about a person

| Data | Table | Notes |
|---|---|---|
| Account: e-mail, name, organisation, role, created date | `users` | Needed to sign in and to scope what the person sees. |
| Sign-in sessions and linked devices: label, dates | `sessions` | Only a hash of the token is stored; it is never shown or exported. |
| Requests the person filed: code, title, status, dates | `requests` | The full request text stays with the project record. |
| Comments the person wrote (not internal notes) | `comments` | Stored under the display name only. If another account shares that name the comments are left out of the view and export and `comments_note` says why, so nobody ever sees someone else's comments. |
| Privacy requests (exports and deletion requests) | `privacy_requests` | The audit trail of this page. |
| Chat intake conversations: what the person and the assistant wrote, date, the request created (RT-0369) | `chat_sessions` (+ `chat_turns`: counts and cost only; `chat_session_requests`: which requests a conversation created, RT-1690) | Kept so the requester and the owner can see how a chat-made request came about. Shown in the view and export as `chat_sessions`; deletion is handled by the owner like the other rows. |
| Google Drive files opened in the chat (RT-0580) | R2 `chat/<session>/…` until confirmed, then `attachments` of the request | The file the person linked is downloaded by the hub, its text is given to the assistant once to draft the request, and the file is attached to the request on confirm (it then follows the attachment rules, opens logged in `file_access`). The log line `chat_drive_open` keeps only actor, session, a hash prefix of the file id, size, entry count and outcome, never content. Every such reply reminds the person to mask customers' personal data. A file of a conversation never confirmed is deleted by the scheduled `chat_drive_sweep` 7 days after the last open. |
| Chat source read by the acceptance-check AI (RT-0400, RT-0398) | `chat_sessions`, `chat_turns`, `events` via the inspection tool `chat_source` | Purpose: let the AI verify that a request was created through the chat. Returns the source mark, status, turn counts, models, AI cost, timestamps and organisation. A real person's conversation is never returned (no text, draft, e-mail or name, only the message count); a test account's conversation is returned redacted and clipped. Every call is logged in `inspect_reads`. |

## Processors

- **Sentry** (Functional Software Inc., EU region `de.sentry.io`, RT-0679, ADR 0105): error reports of the hub Worker and
  the web app, only while `SENTRY_DSN` / `VITE_SENTRY_DSN` are set. A report holds the error, its stack, breadcrumbs of
  outbound fetch/XHR calls and page navigation (no console logs, no clicks or keypresses), the request's method and URL
  path and the `user-agent` / `content-type` headers. No user, cookies, other headers, query string or body is
  collected (`dataCollection` off), and the scrubber `src/observability/scrub.ts` redacts e-mails, phone numbers and
  token-like strings before sending. No tracing, replay or session data.

## Rights flow (page `/privacy`)

1. **View**: `GET /api/me/data` returns the person's own rows above as JSON, shown on the page.
2. **Download**: `GET /api/me/data/export` returns the same JSON as an attachment (`rt-my-data-<date>.json`). Each download is recorded as an `export` row (who, when).
3. **Request deletion**: `POST /api/me/data/deletion` (optional `note`) records one open `deletion` request per person; asking again returns the same request. The owner sees it on the same page and in the log line `privacy_deletion_requested`.
4. **Owner handling**: `GET /api/admin/privacy-requests` and `POST /api/admin/privacy-requests/:id/close` (owner only). Closing sets `status = 'done'` and `closed_at`; the row and its note are kept as the audit trail.

The page promises handling "theo thời hạn luật định"; the exact deadline in Nghị định 356/2025/NĐ-CP is not restated in `standards.ts`, so no number is promised in the UI.

## Not automated yet

- Deletion or anonymisation itself: the owner decides per case what is erased and what must be kept (accounting, legal hold) and does it by hand.
- Correction (sửa) and withdrawal of consent are handled outside the app.
- Owner notification is a structured `console.warn` and the owner's page list; there is no Discord or e-mail notice yet.
- Comments of people who share a display name need a manual export by the owner (no author e-mail is stored on comments).
- The export does not include the full text of requests, attachments or work logs, which belong to the project record.
