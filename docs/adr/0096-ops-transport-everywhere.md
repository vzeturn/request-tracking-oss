# ADR 0096: every call to a project's ops channel goes through one per-project transport

Status: accepted (RT-0607, 2026-11-21). Needed by RT-0595 (acme-einvoice), RT-0596 (wifi-hub), RT-0610 (sea-pms
signal sweep) and the other channels of RT-0592. Builds on ADR 0091 (the `/mcp/ops` relay and its `transportFor` seam),
ADR 0027 (ops agent), ADR 0029 (AI acceptance check), ADR 0039 (library pages) and ADR 0070 (signal sweep).

## Context
ADR 0091 gave `/mcp/ops/:project` a transport seam: a Service binding `OPS_<PROJECT_ID>` when the Worker has one, plain
fetch otherwise. Every other path still called the channel's `mcp_url` from the Internet:
- the ops agent (`src/ai/opsAgent.ts`) handed the URL to the Messages API as an `mcp_servers` entry, so Anthropic's
  servers fetched it from the Internet, where no binding exists;
- the AI acceptance check (`src/ai/acceptCheck.ts`) did the same with the console's read tools;
- the signal sweep (`src/services/signalSweep.ts`) used McpSession over the global fetch;
- the library pages (`src/services/libraryClient.ts`) used a plain fetch.

A project that turns its public `/mcp` off (sea-pms after RT-0599, acme-einvoice with `EINV_OPS_MCP_PUBLIC=false`)
would break all four. Workers VPC adds a second binding kind: a VPC http service has only an `http_port`, so a call
through it must use `http://`, while the stored `mcp_url` is `https://`.

## Decision
- **One chooser.** `opsTransport(env, projectId)` in `src/services/opsTransport.ts` returns `{ kind, binding, fetch }`.
  `transportFor` moved there and is re-exported from `src/mcp/opsProxy.ts`, so existing imports keep working.
  - `service`: a Service binding `OPS_<PROJECT_ID>`. The URL is sent as is.
  - `vpc`: a Workers VPC binding whose name is in `VPC_OPS_BINDINGS`. The URL is sent with `http://`, keeping host, path
    and query. The list is a constant in code. A test reads `wrangler.jsonc` and keeps it equal to the `vpc_services`
    bindings whose name starts with `OPS_` (`KIRO_PROXY` is not an ops channel).
  - `internet`: no binding. Plain fetch, exactly as before.
- **Carried on the channel.** `loadOpsChannel` attaches the transport to the `OpsChannel` it returns. The library client,
  the ops agent and the acceptance check take it from there. The signal sweep calls the chooser itself. `/mcp/ops` keeps
  its own `selfAware(transportFor(...))` wrapper, so the hub's own `/mcp/inspect` stays in-process with the same
  allow-list.
- **Hub-side tool use through a binding.** When the channel's transport is not `internet`, the ops agent and the
  acceptance check do not send `mcp_servers`. `HubConsole` (`src/ai/opsAgentLoop.ts`) opens McpSession over the
  transport, lists the console's tools and offers the model only the allowed ones as ordinary tools. The hub runs each
  `tool_use` itself.
  - Allowed means the same set the `mcp_toolset` enabled before: `allowedToolNames(policy)`, which is read ∪ write
    minus the project's blocked tools and `AI_BLOCKED_TOOLS`. The acceptance check gets read tools only.
  - A tool outside that set is refused in the hub with an error result. It is never sent to the console, and it is
    recorded in the run's tool log, so `toolAnomalies` still sees it.
  - The ops agent keeps its caps: calls, USD with the worst case priced before each call, `OPS_MAX_TOKENS`, and
    `CONCLUDE_NOW` on the last allowed call. Once tools have been used they stay listed, and `tool_choice: none` turns
    them off. The acceptance check keeps its call cap and its last-call `tool_choice: none`. Its `read_attachment` tool
    keeps its name; a console tool with that name is not offered.
  - Each upstream call keeps McpSession's 20 s timeout. One tool result is cut at 60,000 characters. Arguments over
    `MAX_ARGS_BYTES` (64 KB, the `/mcp/ops` limit, now in `opsTransport.ts`) are refused without a call.
  - What the console answers is masked with the project's kit values and the token, as `/mcp/ops` does. The transport's
    `kitValues()` opens the kit before anything is sent; when the kit cannot be opened, nothing is sent (fail closed).
    The answer reaches the model inside an `<untrusted_data source="console_tool">` block (RT-0503). The run's tool log
    keeps the masked text without the frame.
  - The ops agent's hub-side run also has a wall clock, because its tool calls now take the cron invocation's time.
    From `HUB_CONCLUDE_AFTER_MS` (6 min) it asks for the conclusion. At `HUB_RUN_MS` (8 min) it stops before the next
    call with stop `time_cap`. Both are well under the 15-minute cron limit and the 30-minute claim lease.
  - Projects without a binding keep the `mcp_servers` path unchanged.
- **Secrets.** The channel token goes only in the Authorization header. It is masked in every error and log line of the
  new paths: HubConsole, and the signal sweep's unreachable text. HubConsole also masks the kit values.
- **Binding.** `wrangler.jsonc` gets `vpc_services` entry `OPS_ACME_EINVOICE` →
  `00000000-0000-0000-0000-000000000000` (acme-einvoice-ops, `127.0.0.1:5090` through its tunnel).

## How RT-0609 plugs in
RT-0609 adds an Access service token kind, which sends `CF-Access-Client-Id` and `CF-Access-Client-Secret` from the
project's kit on top of the Bearer. Three changes in `src/services/opsTransport.ts`:
1. add the kind to `OpsTransportKind`;
2. give it a `Shape` whose `headers()` returns the two headers (it may be async and open the kit);
3. choose it in `opsTransport`.

`wrap` already adds a shape's headers to every call, and every path already goes through the transport, so no caller
changes. Whether the Access kind runs tools hub-side follows `viaBinding`: any kind other than `internet` does. Anthropic's
servers cannot add the Access headers either, so that is the right default.

## Consequences
- A project can turn its public `/mcp` off once its binding is deployed. `/mcp/ops`, the signal sweep, the ops agent, the
  acceptance check and the library pages all keep working.
- A run through a binding spends a little more hub time, since tool calls now run inside the Worker invocation. A tool
  result is no longer streamed by Anthropic's MCP connector. Model cost is about the same: the tool definitions are
  sent as tools instead of being fetched by the connector.
- Adding a VPC ops channel takes two edits, the binding in `wrangler.jsonc` and its name in `VPC_OPS_BINDINGS`. The test
  fails when one is missing.
- A hub-side run whose console cannot be opened fails the run, as an unreachable `mcp_servers` URL did. The error says
  which binding was tried and never includes the key.
