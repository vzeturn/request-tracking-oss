# ADR 0157: One project read tool for the AI acceptance check

- Status: accepted (2026-11-28, RT-1485). Builds on ADR 0029 (acceptance check), ADR 0155 (read-only evidence tools),
  RT-0607 (hub-run console through a binding), RT-0859 (read-only full access), RT-1476 (`read_request_comments`).

## Context

RT-1451 (acme-checkin) and RT-1467 (pad-order) carry criteria such as "host pda.coralhotel.example resolves to
coral-nha-trang via `tenant_domains`" and "the tool is in `get_project_ops` read_tools". The check could only read its
own project's console (and only when that project handed one over), so a criterion proven by a sibling project's read
tool, or by the handover itself, stayed "needs evidence" even when the proof was one read call away.

## Decision

- **One client tool, `read_project_tool {project?, tool, arguments?}`** (`src/services/acceptProjectRead.ts`), modelled on
  `read_request_comments`. It is offered only when the request's criteria (else description and expected behaviour) name
  a declared read tool (names with `_`) of a handed-over project of the same organisation, or `get_project_ops`; the
  system prompt gets `acceptProjectRule` with the named tools.
- **Least privilege.** Target = the request's own project or a project of the same organisation. Callable tools = the
  handover's `read_tools` minus blocked and `AI_BLOCKED_TOOLS`, computed with `allowedToolNames` read-only and with
  full access forced off: an undeclared, write or blocked tool is refused before the console is opened.
- **Same channel as the ops agent.** `loadOpsChannel` + `HubConsole.open(..., new Set([tool]))` + `hub.call`: the
  project's service/VPC binding, Access headers or internet, kit values and the key masked by value. No new key, no new
  channel, no write path.
- **`get_project_ops`** is answered by the hub from `project_ops`: tool lists, version, `updated_at`. Never the key, the
  console URL or the runbook.
- **Output.** Secrets by value and shape, e-mail, phone numbers and personal JSON fields (`guest_name`, `phone`, `email`,
  `address`, `passport`, ...) masked; cut to 6000 characters; framed as untrusted data. The run's tool log (and so the
  evidence file) keeps `project:tool → masked excerpt`, which shows the call went through the hub.
- **Audit and caps.** Every attempt (allowed, refused, rate limited, bad input) is one `inspect_reads` row (tool
  `accept_read_project_tool`, actor `accept`, `project:tool`) written before the call; a failed audit write fails the
  call. 3 calls per check, 60 per hour.

## Consequences

- RT-1451 / RT-1467 style lines can be graded on a real hub call once the tool is listed in the project's `read_tools`.
- A tool missing from `read_tools` is refused and logged; adding it is a `handover_project` change, reviewed like any
  policy change.
- Personal-data masking is pattern based: an unusual field name can pass through. The answer stays framed, capped and
  logged, and the console's own tools should already return minimal data.
- The prompt and tool list changed, so the golden set must be re-run (`pnpm eval:golden`) before the next deploy.
