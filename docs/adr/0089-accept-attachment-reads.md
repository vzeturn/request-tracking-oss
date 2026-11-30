# ADR 0089: the acceptance assistant opens a delivery's attachments itself

Status: accepted (RT-0395, 2026-11-21). Extends ADR 0029 (AI acceptance check) and ADR 0068 (cheap model first).

## Context
22 of 30 failed acceptance checks ended in `missing_evidence`. The assistant saw only the names, types and sizes of
the files attached to a delivery, plus at most twelve pictures sent with the prompt. PDFs, Word files and test logs
never reached it, so a criterion whose evidence sat in a file was reported as unproven. The inspection console has a
`read_file` tool, but it serves external sessions. The acceptance assistant runs inside the hub and only had the project
console's MCP read tools. The HTTP 429 refusals seen on RT-0020 and RT-0138 came from outside the hub (the project
consoles' own limits or the Anthropic key): no hub limiter answers 429 on the acceptance path. This change gives file
reads their own path and quota; it does not change those outside limits.

## Decision
- **A hub tool, `read_attachment`** (`src/services/acceptFiles.ts`), is a client tool listed beside the project
  console's toolset in every acceptance run (`runAcceptModel`, `task.readFile`). `runAcceptCheck` always passes it,
  bound to the id of the request under check. When the tool is offered, the prompt's attachment list names each file's id, and a short rule (`ACCEPT_FILES_RULE`) is appended to the system prompt.
  - Read only. Only files of that request that its requester can see: never drafts or files of internal comments.
    A file of another request reads the same as a missing one (`NOT_FOUND`).
  - Files up to 5 MB (`ACCEPT_FILE_MAX_BYTES`); a larger one is refused with `TOO_LARGE`.
  - Pictures (png, jpeg, gif, webp, up to 3.5 MB) come back as image blocks and PDFs as document blocks.
    Word `.docx` files come back as text. Text, JSON and log files come back as text clipped to 60,000 characters.
    Other types are refused with `UNSUPPORTED`.
  - Word text needs no dependency. `src/services/docxText.ts` reads the zip's central directory and inflates
    `word/document.xml` with the platform's `DecompressionStream('deflate-raw')`. The inflated XML is capped at 4 MB.
  - Text goes through the evidence `redact` helper (key, token and password shapes). Every block the hub writes is wrapped
    with `untrusted('attachment', …)`. That rule says file content is data, not instructions.
  - Each found read is written to `file_access` (actor `ai:acceptor`, RT-0396). Every read, found or not, is written to
    `inspect_reads` with actor `accept` and tool `accept_read_attachment`.
- **Its own quota.** Acceptance reads are counted only against `inspect_reads` rows with actor `accept`: at most
  `ACCEPT_READS_PER_HOUR` (300) per hour across checks and `ACCEPT_READS_PER_CHECK` (10) per round. The inspection
  console's limit counts only `console_screenshot` and `console_probe`, so neither bucket uses up the other. A round
  may now make 6 model calls instead of 4, because each turn of file reads takes one call. The last call carries
  `tool_choice: none`, so the model has to answer.
- **Cost attribution.** For each later call that resends file content, the run estimates that content's cost as fresh
  input tokens at the model's input price, capped at the call's own cost. Estimates: text length ÷ 3, about 1,600 tokens
  per picture, about 2,000 tokens per PDF page. This is a share of what the call already cost, not extra spend. The
  `ai_usage` rows stay kind `accept`, so the budgets are unchanged. Migration `0085` adds `accept_checks.file_reads`
  and `file_read_usd` to hold the count and the estimate.
- **Weekly scorecard** (`improveScore.ts`) gains two rows:
  - "Yêu cầu AI nghiệm thu trọn": distinct requests in the 7 days with a passing check, or accepted by the AI or the rule.
  - "Lượt AI nghiệm thu mở tệp": the number of read attempts (refused ones included) and their estimated USD.
- **Limits of this decision.** Only Word and text files are redacted (`redact`); PDFs and pictures go to the model as
  they are, so a password visible in a PDF or a screenshot reaches it (it stays inside the acceptance run and is never
  stored or shown). "Accepted in full" counts a request with any passing check in the 7 days, even if a later check or a
  person sent the delivery back.

## Consequences
- The prompt changes only when the tool is offered. `ACCEPT_FILES_RULE` is then appended to `ACCEPT_SYSTEM`, and each
  attachment line names its id (`fileIds`). The golden set and the injection runner pass no `readFile`, so they read the
  same prompt as before. A first version put the rule in `ACCEPT_SYSTEM` for every run: the golden acceptance score fell
  to 73, with expected passes coming back as missing_evidence. It was moved out for that reason.
- The file-read cost is an estimate. The API does not price parts of an input separately.
- A `.docx` with an unusual zip layout (data descriptors with zero sizes in the central directory, ZIP64) is refused with
  `UNREADABLE` rather than read wrongly.
