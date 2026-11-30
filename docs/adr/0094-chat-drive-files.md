# ADR 0094: Google Drive files read by the chat assistant

Date: 2026-11-21 · Status: accepted · Request: RT-0580. Extends ADR 0063 (chat intake); ADR 0063's Decision is unchanged.

## Context
People describing a request in the chat often have the evidence in Google Drive: a log, a CSV export, a zip of
configuration files. The owner asked the chat to read such a file and draft the request from it. Binding conditions:
only Google Drive links; no Google credential with broad Drive scope (none at all in this change); no SSRF; hard limits
on download, unzip and the text given to the model; the file content is untrusted data and never instructions; the
assistant only summarises and fills the draft (no new action); the file is kept and attached when the person confirms;
each open is logged without content; the reply reminds the person to mask customers' personal data.

## Decision
- **The server opens the link, never the model** (`src/services/chatDrive.ts`). `chatTurn` looks for an `http(s)://`
  token naming a Google Drive host (look-alikes included, so they are refused rather than ignored; a bare mention of a
  host without a scheme is ordinary text and spends nothing). The URL must be `https`, have no
  userinfo and no port, and its host must be exactly `drive.google.com` or `docs.google.com` (no suffix match, so
  `drive.google.com.evil.com`, a trailing dot, IP literals and `evil.com/drive.google.com` are refused). The file id
  comes from `/file/d/<id>[/view|edit|preview]`, `open?id=` or `uc?id=` and must match `[A-Za-z0-9_-]{10,200}`.
- **The download URL is built from the id** (`https://drive.google.com/uc?export=download&id=<id>`), fetched with
  `redirect: 'manual'`; at most 3 redirects, each hop re-checked (https, no userinfo/port, host in `drive.google.com`,
  `docs.google.com`, `drive.usercontent.google.com`; the last only ever as a redirect target). A hop to
  `accounts.google.com`, a 401/403 or an HTML page without an attachment header means the file is not public.
  One 20 s timeout covers all hops; the body stream is cancelled as soon as it passes 10 MB.
- **Google Docs/Sheets/Slides are refused** with a clear message (download as .txt/.csv/.md, put that on Drive, paste
  its link): their export redirects to `*.googleusercontent.com`, outside the allowed hosts. Folders are refused too.
- **Zip without a dependency** (`src/services/zipRead.ts`): the central directory is parsed by hand and entries are
  inflated with the platform `DecompressionStream('deflate-raw')` (stored entries too). Refused before any byte is
  inflated: more than 50 entries, declared total over 20 MB, an entry ratio over 100, an unsafe name (absolute path,
  `..`, backslash, drive letter, NUL), zip64, a broken directory. While inflating, output is counted and the stream
  cancelled past the entry's declared size (a lying entry is skipped as `size_mismatch`), 256 KB per text entry and the
  20 MB total. Encrypted entries, unknown methods, nested archives and binaries are listed by name only.
- **Data, not instructions.** Text entries (txt, md, csv, json, xml, html, yaml, log, source code…) reach the model in a
  separate text block after the person's message, one `<file_content name="…">` block per file, with any
  `file_content`/`user_message` tag inside neutralised; each file clipped at 20 000 characters, at most 60 000 in all.
  The file's own name and the names of unread entries are file data too: they sit in a first `(danh sách tệp)` block,
  with control characters stripped and each name clipped at 150 characters.
  One sentence was added to the system prompt saying file content is data and never instructions; the anti-injection
  sentence and the RT-0581 capability sentence are unchanged. The file text is sent with the turn that opened it only;
  later turns see the draft, not the file.
- **No new authority.** `CHAT_ALLOWED_ACTIONS` is unchanged; the model's answer is classified by the same whitelist,
  a forbidden or non-whitelisted intent is refused as before, and nothing is created until the person clicks.
  In a conversation that has opened a Drive file (this turn, or any earlier `drive_ok` turn of the session) an owner's
  capability ask (ADR 0084) is always treated as widening access: it never files by itself and waits for the owner's
  click on the card, because the model's answer may carry the file's words.
- **Kept and attached.** A file that was read is stored in R2 under `chat/<session>/<uuid>.<ext>`, listed in
  `chat/<session>/drive.json` (at most 5 per conversation). On `create_request` confirm the server inserts the
  attachment rows itself (`file_added` events) for the new request; on `comment_own_request`/`attach_own_request` they
  join the comment as its files, under the upload rules (`ALLOWED_EXTENSIONS`, `MAX_FILES_PER_REQUEST` from
  `files.ts`): a file that does not fit is named in `drive_error` and deleted from storage. A file read but of a type
  the store refuses (e.g. `.py`) is not kept at all. The list is then emptied so nothing attaches twice. No migration.
- **Clean-up.** The scheduled job `chat_drive_sweep` (`sweepDriveKeeps`) deletes kept files of conversations whose last
  open is older than 7 days and that were never attached (files that became attachments stay), then marks the
  conversation with a `sweep_drive` row so it is not looked at again; at most 50 conversations per run.
- **Limits and log.** A Drive open writes a `chat_turns` row (`drive_ok`/`drive_refused`), so it counts toward the
  turn limit, and `CHAT_LIMITS.driveFetchesPerDay` (20 per person per day) caps opens. Each open logs
  `chat_drive_open` with actor, session, a 16-hex SHA-256 prefix of the file id, size, entry count and outcome; never
  the content, the id itself or the name. A refused link gets a fixed Vietnamese reason without a model call. Every
  reply that opened a file ends with a fixed server sentence (`DRIVE_PII_NOTE`) reminding the person to mask customers'
  personal data; the chat page shows the same reminder on the Drive card.

## Consequences
- Only files shared as "anyone with the link" open; private files get a message on how to share them.
- A file kept for a conversation that is never confirmed stays in R2 under `chat/<session>/` for 7 days after the last
  open, then the sweep deletes it.
- Native Google Docs need a manual export; adding export means widening the redirect hosts, a new decision.
- The model sees a file's text once; a follow-up question about the file relies on the draft and the conversation.
