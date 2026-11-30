# ADR 0111: Full console access of the hub's AI

Date: 2026-11-23 · Status: accepted · Request: RT-0857 · Amends: ADR 0027

## Context
The ops agent could call only the tools a project declared as `read_tools` / `write_tools` at handover. A missing tool
meant a stalled request until a project session upgraded the policy, while the hub has the token budget to investigate.
The owner asked for the hub AI to have full access to the projects, code to MCP.

## Decision
- Setting `ai_full_access` (`src/services/fullAccess.ts`), on unless set to `0` / `off` / `false`. While on, the ops agent
  may call every tool the project's console lists (`allowedToolNames` / `toolsetFor`, `full_access` in `ToolPolicy`).
- Still refused: the project's own `blocked_tools` (money, deploys, deleting customer data), `library_account_action`
  outside owner mode (ADR 0109), and the owner's standing guards in the system prompt (money, deploys, customer-data
  deletion, passwords, secrets go to `needs_owner`). Every write still states its reason and is logged.
- Anomaly detection no longer flags an undeclared tool under full access; a blocked one is still an anomaly.
- Code is already readable across projects through `repo_file` / `repo_changes` (ADR 0083).

## Consequences
Faster investigation without waiting for handover upgrades. Risk is bounded by project blocked lists, budgets and run
caps; a project that wants a tool kept from the AI must list it in `blocked_tools`. Switch off: set `ai_full_access` to `0`.

## Amendment (RT-0859, 2026-11-23): every path
- Undeclared tools are classed by name (`classifyTool` in `opsChannel.ts`): blocked → declared → a write word
  (execute, retry, revoke, migrate, create, delete, call, …) = write → a read word (list, get, health, query, …) = read →
  anything else = write. Unknown names are never treated as reads.
- Acceptance check (`checkPolicy`) and signal sweep use every tool classed read, never a write.
- `/mcp/ops` relay lists and relays every unblocked tool, marked [đọc]/[ghi]; blocked tools stay hidden and refused.
- Code: the ops agent gets the hub-run repository tools `repo_file`, `repo_changes`, `repo_tree` (whole tree) and
  `repo_search` (GitHub code search scoped to the project repo; repo:/org:/user: qualifiers refused) through the kit's
  `GH_TOKEN`, run hub-side (`LocalTool`), masked and framed as untrusted. Secret-looking paths are hidden.
- Writing code stays with project/cloud sessions: the agent concludes `needs_code` with the files and lines involved.
- `ai_full_access` = `0` returns every path to the declared policy.
