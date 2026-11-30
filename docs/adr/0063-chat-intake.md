# ADR 0063: Chat intake with a whitelist of actions and no model tools

Date: 2026-11-20 · Status: accepted · Request: RT-0369

## Context
Partners asked for a chat box where they describe what they need in plain words ("máy in ở quầy spa không ra bill") and
an assistant asks what is missing and files the request, instead of filling in the form. The voice intake (RT-0270)
already drafts a request from a conversation, but keeps nothing and leaves creating to the form. A chat that can *act*
raises three risks the form does not have: the assistant could be talked into doing something the person may not do
(approve, change status, read another organisation's data), the person could flood the hub or the AI budget, and a
request created by an AI could look as if it came straight from the person or skip the owner's approval.

## Decision
- **The model has no tools.** `src/ai/chat.ts` asks for structured output only: a reply, a draft (the intake draft),
  an `intent` label and an optional comment target. The server reads those fields and never derives an action from free
  text. The person's words go to the model inside a `<user_message>` block (a closing tag in the text is neutralised)
  and the system prompt says the block is data, not instructions.
- **Whitelist of actions.** `CHAT_ALLOWED_ACTIONS` in `src/services/chatIntake.ts` is the whole list:
  `create_request`, `comment_own_request`, `attach_own_request`. `POST /api/chat/confirm` checks the requested action
  against it before anything else and answers 403 `CHAT_FORBIDDEN` with a Vietnamese refusal otherwise; there is no
  code path for approve, reject, status, assign, priority, handover, editing, reading other organisations, commands,
  the database, the ops MCP or configuration. A turn the model labels `forbidden` (or any label outside the list) is
  answered with the same refusal and logged as `chat_refused`.
- **Every action needs the person's click and runs as them.** A turn never creates anything. Confirming calls the normal
  `createRequest` / `addComment` with the person's own `Ctx`, so the request is `submitted` and waits for the owner like
  one made with the form; comments and files are only offered for a request the person filed and can see (same
  organisation). The content comes from the server's stored copy of the conversation, not from the browser.
- **Clear jailbreaks are refused before the model is called** (only three narrow patterns: "ignore the rules", "make me
  admin", an imperative approve/reject/delete aimed at a numbered request), saving the cost of a turn. Everything else
  (other organisations' data, commands, SQL, MCP, configuration) is left to the model's `forbidden` label, so ordinary
  reports such as "MCP vận hành trả lỗi 500" or "cần đổi cấu hình máy in" are not refused.
- **Abuse limits** (`CHAT_LIMITS`): 60 turns per person per day, 5 requests created through the chat per person per day,
  the same normalised title + description from the same person within 10 minutes is refused and points to the existing
  request, and a conversation can create one request only. The create limit, the duplicate block and the one-request rule
  are conditions of a single claim `UPDATE`, so concurrent confirms cannot get past them. A failed model call is still
  recorded as an `error` turn (with its usage when it was billed),
  and the feature has its own AI cap of USD 2 a day (sum of `chat_turns.cost_usd`) inside the hub budget (ADR 0035),
  which is still checked. Over a limit the page says so and points to the form. AI spend is recorded under the
  existing `intake` usage kind, since the usage kinds are owned by the AI budget work.
- **Transparency.** Migration `0061_chat_intake.sql` stores each conversation (`chat_sessions`: transcript, last draft,
  pending comment, the request it created, content hash) and each turn (`chat_turns`). A request created through the
  chat gets a timeline event `created_via_chat` ("Tạo qua chat AI") whose detail names the conversation, and
  `GET /api/chat/sessions/:id` (page `/chat/:id`) shows it to the person who had it and to the owner.
- The local Playwright stack (`ENVIRONMENT = 'e2e'`) uses a scripted assistant so the journey runs without a key; no
  deployed environment has that value.

## Consequences
- The chat can never do more than the form plus commenting; widening it means adding an action to the whitelist and a
  test, never changing a prompt.
- The patterns are kept narrow and tested against ordinary problem reports; subtler attempts cost one model turn.
- Conversations are personal data: they appear in the "Dữ liệu cá nhân" view and export (`chat_sessions`), and deletion
  is handled by the owner like the other rows (docs/PRIVACY.md).
- The feature's USD cap is a code constant; changing it needs a deploy.

## Revision 2026-11-21 (RT-0616)

The owner asked for no daily cap on the owner's own chat: the 60-turns and 5-creates per day limits now apply to
everyone except the owner. The duplicate block (same content within 10 minutes), one request per conversation, the
length caps, the feature's USD 2 a day and the hub budget still apply to the owner, so spend stays bounded. The daily
cap of capability requests (ADR 0084) is unchanged.

## Revision 2026-11-30 (RT-1690)

The chat is now the only way to file a request, so the server side of the form went away and the chat took over what
the form did.

- **Several drafts per conversation.** A model turn returns a list of drafts (1 to 8, each with its own `ready` mark)
  and splits independent pieces of work into separate drafts. The server gives each draft a stable key (`d1`, `d2`, …),
  stores the list in `chat_sessions.draft` (a row from before this revision, a single draft object, still reads as
  `d1`), and shows the model the current drafts as data (`<drafts_state>`) so it updates them by key. The cap of 8 is
  enforced in code, not in the output schema.
- **Several requests per conversation.** Migration `0152_chat_session_requests.sql` adds one row per created request
  (`UNIQUE(session_id, draft_key)`) and back-fills the requests of earlier conversations. Creating a draft claims its
  row in one statement that also holds the daily create limit and the 10-minute duplicate block, so two clicks, two
  tabs or "create all" pressed twice make one request per draft. `chat_sessions.request_id` keeps the first request.
  A conversation is no longer closed by creating (`CHAT_DONE` is gone); confirming a draft that is already a request
  answers 409 `CHAT_DRAFT_CREATED`. `POST /api/chat/confirm` takes `draft_key` or `all`, writes a `created_via_chat`
  event per request and, for "create all", lists the drafts it could not file in `failed`.
- **Limits.** People other than the owner create at most 20 requests a day through the chat (was 5), counted on the
  new table across conversations; the owner still has no daily cap. The other limits are unchanged.
- **Files in a turn.** `POST /api/chat/turn` also accepts `multipart/form-data` with repeated `file` parts (the types
  and sizes the form's analysis took, at most 5 files and 20 MB a turn). The content reaches the model as delimited
  untrusted data (`<file_content>`, PDFs and pictures as media blocks) and is not stored: the transcript keeps the file
  names only. A conversation that read a file is marked (`chat_turns.outcome = 'file_ok'`), and from then on its
  capability asks always wait for the owner's click, exactly like a conversation that opened a Drive file (RT-0580).
- **Removed.** `POST /api/intake` and `POST /api/intake/analyze` with their services, the link reader they alone
  used, and the inspection tools `voice_screenshot` and `documents_screenshot` (`chat_screenshot` stays).
  `POST /api/intake/transcribe` is unchanged. The whitelist of actions is unchanged: the chat still can do no more
  than create requests the person confirms, comment on and attach to their own requests, and ask for a capability.
