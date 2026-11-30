# Connecting a partner AI agent

Your organisation's own AI agent can work with Request Tracking directly, machine to machine (RT-0523, ADR 0085).

## Endpoint and key
- URL: `https://rt.hubsite.example/mcp/partner` (MCP, JSON-RPC 2.0 over HTTP POST, stateless; batches of up to 20 messages).
- Header: `Authorization: Bearer pak_<id>_<secret>`. The key is given to you once by the RT owner over a private channel.
  Keep it in your secret store; never put it in a request, comment or log. Ask the owner to revoke it if it leaks.
- The agent acts as "Agent <your organisation>" and sees only your organisation's projects and requests.

## Tools
| Tool | What it does |
|---|---|
| `list_projects` | Your projects (id, name, description). |
| `create_request` | File a request (`project_id`, `type`, `title`, `priority`, `description`, ...). It waits for approval. |
| `list_requests` | Your requests, newest change first; filter by `status[]`, `project_id`, `q`. |
| `get_request` | One request: status, `open_question`, tasks and progress, `delivery` (solution, result, verification, partner_check), comments, `actions`. |
| `add_comment` | Comment on a request (when the work waits on you, the comment is your answer). |
| `answer_question` | Answer the team: `option_index` of the offered options, or `answer` text. |
| `confirm_delivery` | Accept a delivered request after checking it. Not right? `add_comment` instead. |

## Limits (per key, defaults)
120 calls per hour, 1000 calls per day, 30 new requests per day (the owner may set others). Over a limit the reply is a
JSON-RPC error `-32029` with `data: {window, limit, retry_after}` and, for a single message, HTTP 429 with `Retry-After`
(seconds). Wait that long before retrying.

## Errors
| Where | Code | Meaning |
|---|---|---|
| HTTP 401 | `-32001 Unauthorized` | Key missing, unknown, revoked or expired. |
| HTTP 429 / batch item | `-32029` | Rate limit reached; see `retry_after`. |
| HTTP 400 | `-32700` / `-32600` | Body is not JSON / batch too large. |
| JSON-RPC | `-32601` | Unknown method. |
| Tool result `isError` | `NOT_FOUND`, `FORBIDDEN`, `INVALID`, `WRONG_STATUS`, `CONFLICT`, `INTERNAL` | The text starts with the code. `NOT_FOUND` also answers a request of another organisation. |

## Example
```bash
curl -s https://rt.hubsite.example/mcp/partner \
  -H "Authorization: Bearer $RT_PARTNER_KEY" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_requests","arguments":{"status":["delivered"]}}}'
```
Every call is recorded (tool, request id, outcome) for the owner's audit.

## Who mints keys

The owner or the iMac (`partner_agent_key_create`, `partner_agent_key_revoke`, ADR 0085). A cloud session may mint only a
one-day verification key for the owner's own organisation `sr` (`expires_days: 1`), which sees no partner's data, and
may revoke any key (RT-0593); it cannot mint a key for a partner organisation. A cloud verification key keeps the
default limits and is revoked right after the check.

## Checking the gateway (hub AI, RT-0585)

The hub's own assistants (ops agent, AI acceptance check) read the gateway through the read-only inspection console
`/mcp/inspect` (`RT_INSPECT_TOKEN`), never with a partner key:

- `partner_agent_audit`: summary first (rows returned, their count per outcome and time span), then the limits in force (defaults, maxima,
  401 / `-32001` and 429 / `-32029` with `Retry-After`), every key without its secret (per-key limits, expiry, state,
  calls today and this hour) and the newest audit rows. Filters `org`, `key_id`, `outcome`, `limit` (1-200).
- `partner_gateway_probe`: runs the real `/mcp/partner` handler with no key, a made-up key, a ten-minute probe key of
  `sr` (tools/list, read an `sr` request, refused another organisation's request) and the same key once revoked. Returns
  pass/fail per check and the audit rows it wrote, never the key or request content. At most 20 probes a day.
- The ops agent and the AI acceptance check get these tools only when the project's tool policy (`read_tools`,
  `handover_project`, ADR 0083) lists them; the probe writes a revoked key and audit rows, so it is listed on purpose.
- Per-test results of a delivery: `test_cases` (Playwright or Vitest/Jest JSON report attached to the delivery).
