# ADR 0099: ops channels behind Cloudflare Access get a service token on every call

Status: accepted (RT-0609, 2026-11-22). Plugs into ADR 0096 (one per-project transport). Needed by RT-0597
(acme-checkin, `arrival.pms.id.vn/mcp`) and RT-0598 (store-pos, `pos.hubsite.example/mcp`), part of RT-0592.

## Context
Some ops consoles cannot sit behind a Worker binding but can sit behind a Cloudflare Access application with a service
token policy; the app then checks `Cf-Access-Jwt-Assertion` (checkin PR #170, storepos PR #135). The hub must send
`CF-Access-Client-Id` and `CF-Access-Client-Secret` on every call to such a channel, next to the console's Bearer. The
Messages API `mcp_servers` connector cannot add those headers, so a model on Anthropic's servers cannot reach the channel.

## Decision
- **Where the token lives.** In the project's cloud kit (sealed, `cloud_kits`), under the names
  `OPS_<PROJECT_ID>_CF_ACCESS_CLIENT_ID` and `OPS_<PROJECT_ID>_CF_ACCESS_CLIENT_SECRET` (`accessKitNames`), e.g.
  `OPS_ACME_CHECKIN_CF_ACCESS_CLIENT_ID`. Both must be set; one alone changes nothing. Being kit values, they are
  already masked in every console answer (the `/mcp/ops` relay and HubConsole mask all kit values). They are hub-only:
  `HUB_ONLY_KIT_NAME` in `cloudPass.ts` takes them out of what a session reads (`cloud_secrets`, kit keys), so a
  session holding the console's Bearer never holds the second half. `request_capability`'s kit-to-kit copy
  (`sourceOf`) refuses them too, in the exact and the `_<PROJECT>` suffix form. Their names stay visible (`secret_names`).
- **No redirects.** When the shape adds headers, `wrap` sends `redirect: 'manual'`: a 3xx is returned as is, never
  followed, so the Access token and the Bearer cannot be handed to another host.
- **New kind `access`.** `resolveOpsTransport(env, projectId)` (async) starts from `opsTransport` (bindings only, unchanged)
  and, when the kit lists both names, wraps its fetch with a `headers()` shape that opens the kit at call time and adds the
  two headers. Kind is `access` when there is no binding; a project with a binding keeps `service`/`vpc` and still sends
  the headers. Missing or blank values throw before anything is sent, naming only the kit keys.
- **Every path.** `loadOpsChannel` uses `resolveOpsTransport`, so the ops agent, the acceptance check and the library
  pages get it from the channel. `transportFor` (the sync seam of `/mcp/ops` and the signal sweep) resolves lazily on the
  first call and keeps the result; a failed resolution is retried on the next call.
- **Hub-side tools.** `viaBinding` is true for every kind but `internet`, so an `access` channel runs its tools in the hub
  (HubConsole over McpSession), with the same allow-list, caps and masking as ADR 0096.
- A project without the two names behaves exactly as before: one extra read of the kit's names (no decryption) per
  transport.

## Consequences
- Turning Access on for a project: create the Access app + service token, put the two values in the project's kit
  (`set_cloud_kit`, step-up), then switch the app's Access policy on. The hub starts sending the headers at the next call.
- Cloud sessions and kit keys of that project never get the token; the iMac's kit pull (`pullCloudKit`, owner machine)
  still does, so the iMac can rotate it. The Bearer alone no longer opens the console from the Internet.
- A session that rewrites its kit with `set_cloud_kit` without `merge` drops the token; the channel then falls back to
  the `internet` kind and Access refuses it, a visible failure rather than a leak.
- `transportFor` no longer returns the global `fetch` itself for a project without a binding; it returns a wrapper that
  calls it.
