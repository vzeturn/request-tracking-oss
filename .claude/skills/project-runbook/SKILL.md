---
name: project-runbook
description: Use when a request can be settled through a project's admin console without code (a look-up, a check, a safe data operation), or before touching a project's live data. Read the project's ops runbook and tool policy (get_project_ops, the handover data) first and follow its checks; never use blocked tools.
---

# Reading a project's ops runbook

## Where the runbook lives
Each project that handed itself over to the hub (`handover_project`) has an ops channel: the admin console's MCP URL,
an encrypted key the hub never shows, a tool policy and a runbook of at most 8000 characters.
- `get_project_ops` with `project_id`: console URL, tool policy (`read_tools`, `write_tools`, `blocked_tools`),
  runbook, version and a key fingerprint. Without `project_id`: one line per project, which shows the projects that
  have no ops channel yet.
- The hub's ops agent receives the same runbook and policy in its instructions, under "Sổ tay vận hành" and
  "Công cụ".

## How to use it
1. Find the runbook section that matches the request (a look-up by order, table, guest, invoice number...). Use the
   identifiers it names; ask for a missing one rather than scanning everything.
2. Use read tools first. One look-up job should need only a few calls: the right read tool with the right key.
3. Write only with a tool listed in `write_tools`, only when the request needs it, and state the reason for each write.
   Re-read afterwards to confirm the effect.
4. Never call a tool in `blocked_tools` or one the hub blocks for AI (account administration). Money, deploys,
   deleting customer data, secrets and user permissions go to the owner (`needs_owner`).
5. When the runbook has no answer or a needed tool is missing, say exactly which tool and for what in
   `missing_tools`; the hub raises an upgrade request from it.
6. When the runbook is wrong or out of date, say so in the answer to the team; the project session refreshes it with
   `handover_project` (`runbook`, `changes`).

## Writing the answer
- Plain Vietnamese for the requester: the result and what was done; no app names, internal paths, keys or extra
  personal data.
- `verification`: one line per check, where checked and what was seen (see the delivery-verification skill).

## Keeping runbooks alive (project sessions)
- After a feature or fix, call `handover_project` with `changes` and any updated `runbook`, `read_tools`,
  `write_tools`, `blocked_tools`. Lists given replace the old ones; omitted fields stay.
- A runbook gives concrete recipes: which tool, which argument, what a healthy answer looks like.
- No secrets in summary, runbook or changes; the key goes only in `mcp_token`.
