# ADR 0084: Capability requests filed by the chat assistant

Date: 2026-11-21 · Status: accepted · Request: RT-0581. Extends ADR 0063 (chat intake) and ADR 0082 ("Gỡ chặn").

## Context
When the hub's AI is blocked because it lacks a tool, key, access or feature, the owner had to write the grant request
by hand. The owner asked the chat to notice the gap, draft and file the grant itself, mark it "Gỡ chặn" and link the
blocked request, with routine grants approved by the existing policy and anything that widens access or is destructive
still needing one click from the owner. Binding conditions: the AI never grants itself access or widens a capability
without a request, a log and an approval step; it never approves widening or destructive work itself; every decision
is logged and visible to a person; chat text may carry injected instructions and is data.

## Decision
- **A new whitelisted action.** `request_capability` joins `CHAT_INTENTS` and `CHAT_ALLOWED_ACTIONS` (ADR 0063: widening
  the chat means adding an action and a test). The model still has no tools; it fills a structured `capability` field
  (`project_id`, `missing[]`, `blocked_request_id`, `why`, `widens_access`) that the server reads. One sentence was
  added to the system prompt; the anti-injection sentence is unchanged.
- **Owner only.** A partner's turn with that label is an ordinary draft turn: nothing is filed, no pending is stored.
  `POST /api/chat/confirm` with `request_capability` answers 403 `CHAT_FORBIDDEN` for anyone but the owner.
- **The server decides, not the model** (`src/services/chatCapability.ts`): the project must be one the owner sees
  (`listProjects`); `missing` must hold 1 to 10 non-empty items, each clipped to 300 characters (more than 10 is
  refused with a request to split); a `blocked_request_id` that does not exist or is closed is dropped.
- **Risk is an allowlist, not a blocklist.** A request is filed without the owner's click only when all three hold:
  the model said `widens_access: false` (missing or anything else counts as true); every item reads as read-only
  access (`CAPABILITY_READ_WORDS`: đọc, xem, tra cứu, liệt kê, read, view, list, get, inspect…); and no word of
  `CAPABILITY_RISK_WORDS` (write/ghi, sửa/chỉnh sửa/cập nhật/update/edit/modify/insert/create, admin/quản trị, root,
  toàn quyền, delete/xoá/drop/purge/reset, secrets/khoá/token/api key/credential, chạy lệnh/execute/shell/ssh,
  migration, rotate, revoke…) nor of the grant auto-approval's destructive words (`destructiveWord`, ADR 0036)
  appears anywhere in the items or the reason (items beyond the cap included). Everything else is **risky**.
- **Not risky: filed at the turn** through the AI loop's `fileProposal` (origin `ai_grant`, duplicate check,
  `approveNow` as for every AI grant since RT-0451, "Gỡ chặn"). The request gets a `created_via_chat` event naming the
  conversation, the blocked request gets a comment saying it waits on the grant, and the reply gives the code and says
  it can be rejected or cancelled on the request page. An open duplicate files nothing; it is marked "Gỡ chặn" and the
  reply points to it.
- **Risky: filed only on the owner's click.** The checked fields are stored as the session's pending; the page shows a
  warning card with "Duyệt và tạo yêu cầu". Confirming re-checks the stored copy (never the browser body), files the
  grant with `approveNow: false` and an **explicit owner hold** (`requests.owner_hold = 1`, migration 0083, option
  `ownerHold` of `createRequest`/`fileProposal`), then approves it with the owner's own `Ctx` through the normal `act(..., 'approve')`
  transition with the note "Chủ dự án duyệt trong chat AI (hội thoại #id)", so `decided_by` is the owner and the
  timeline shows the approval. If that approval meets a changed status (409), the reply and the card give the
  request's real status instead of claiming an approval.
- **The hold does not depend on wording.** The AI pre-review (`runTriage`) still reads a held request, as advice only:
  it never merges, asks, fast-tracks, approves (`autoApprove` and `fastTrack` refuse it, which also covers
  `reconsiderHeld`) or rejects it. Only a person with the owner role approves it.
- **Partners** asking for a capability get a fixed reply ("Chỉ chủ dự án mới xin cấp …"), not the model's text, and
  their draft can still be sent as an ordinary request.
- **Limits and log.** At most `CHAT_LIMITS.capabilitiesPerDay` (10) filings per owner per day, counted from
  `chat_turns` rows with outcome `capability_filed` (no migration). Every decision logs `chat_capability` with actor,
  session, outcome (filed, duplicate, pending, invalid, limit), risk flag and request id, never the free text. Turns are
  recorded with outcome `capability_<state>`.

## Consequences
- The owner no longer writes grant requests; each one is still a request with an approval step, a timeline and a log,
  and is reversible (reject or cancel on the request page).
- Widening access always takes the owner's click; anything not plainly read-only asks ("không ghi", "công cụ mới" also
  ask). Adding a read word to the allowlist is a reviewed code change with a test.
- The daily cap is checked before filing, not inside one atomic statement: two simultaneous turns of the same owner may
  pass it by one. Acceptable for an owner-only feature; a claim column would need a migration.
- A confirm consumes one extra `chat_turns` row (outcome `capability_filed`), which also counts toward the turn limit.
