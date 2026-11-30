# 0001 — One Worker on Cloudflare, three machine doors

Status: Accepted (2026-11-17); sign-in part superseded by 0003

## Context
The tracker serves a handful of people (owner, partner staff) and one coding agent. It must cost close to
nothing, live at rt.hubsite.example, take approvals from Discord and be driven by the agent over MCP.

## Decision
- One Worker (Hono) serving the API and the SPA as static assets; D1 for data, R2 for attachments.
- People sign in through Cloudflare Access with an e-mail one-time code. Access allows any verified e-mail;
  the `users` table decides who gets in and with which role, so access is managed in the app's admin page.
- Three paths bypass Access and authenticate themselves: `/mcp` (bearer token), `/discord/interactions`
  (Ed25519 signature + allow-listed user ids) and `/api/ingest/*` (bearer token).
- MCP is stateless streamable HTTP (one JSON-RPC message per POST), so no Durable Object is needed.
- Discord uses HTTP interactions and REST calls only; no gateway connection.
- Workflow rules live once in `src/shared.ts` and are applied by one service layer for all three doors.
- Monthly cost = the SR Cost Calculator statement (pushed, evidence stripped) plus work logged per request.

## Consequences
No always-on compute and no per-seat cost. Discord cannot read free-text channel messages (no gateway);
everything goes through buttons, dialogs and `/rt`. Rotating a machine token means updating the Worker
secret and the one caller.
