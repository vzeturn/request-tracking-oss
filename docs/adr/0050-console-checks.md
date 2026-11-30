# ADR 0050 — Console checks for the acceptance assistant (untrusted view and machine-path probe)

Date: 2026-11-20 · Status: accepted (RT-0297, for RT-0255)

## Context

The acceptance check of RT-0255 (console links are only `https://<app>.vendor.example`; a trust link opens a console
straight away) was blocked: the inspection console (ADR 0037, 0048) could only look at the hub itself. It asked for a
screenshot of each platform console as a superadmin, on a trusted and an untrusted device, and for a way to call the
machine paths (API, webhook, MCP) on a console host and compare status codes.

The request was approved with compliance conditions: no real superadmin account and no long-lived session; nothing is
done, written or created on a console; machine paths only by GET/HEAD without keys (or a read-only test key) and only
on an allow-list, returning status and headers; no stored picture with customer data; every call logged.

## Decision

- `console_hosts {}` lists the consoles from the Cloudflare Access apps (the host handed out, `consoleUri`, ADR 0047),
  plus the probe allow-list. Only these hosts are accepted by the two tools below.
- `console_screenshot {id, host, viewport?}` opens `https://<host>/` in the hub's headless browser with **no cookie and
  no identity** (an untrusted device). Only GET/HEAD requests leave the page; a form post is aborted and reported. It
  returns the main-frame redirect hops (query strings hidden: Access and OIDC carry state, nonce and codes there), the
  final URL, a DOM readout and the PNG in the MCP result only (nothing is stored).
- `console_probe {id, host, path, method?}`: GET or HEAD, no key, no cookie, redirects not followed, 15 s timeout; the
  body is never read; only the status, a fixed set of headers (location with its query hidden) and the time. Paths:
  exactly `/`, `/sso`, `/login`, `/health`, `/healthz`, `/mcp`, `/robots.txt`, or under `/api/`, `/webhook/`,
  `/webhooks/`, `/mcp/`, `/.well-known/`, `/sso/`; no query, no dot segments.
- At most 60 screenshot and probe calls an hour across callers; every call (including refused-by-error ones that
  reached the host) is written to `inspect_reads`.
- **The trusted-device view is not built.** Showing a console as a signed-in superadmin needs a console identity: the
  hub would have to issue an OIDC code to a capture session, which ADR 0047 forbids ("a capture session never signs
  anyone into a console"). That reverses a security rule and is left to the owner.

## Consequences

The assistant can check that a bare console host leads to single sign-on (and through the hub's OIDC), and that
machine paths answer as expected without a session, with no credentials ever in play. Checking what a trusted device
sees after sign-in still needs a person, or a later owner decision on a dedicated console test identity.

## Ghi chú sửa đổi

- 2026-11-21 (RT-0455): added the read-only tool `access_config {id, host?}` so the acceptance check can read, by itself,
  the Cloudflare Access settings it needs: the organisation's auth domain, session length and MFA methods
  (`allowed_authenticators`, `mfa_disabled_for_users`) and, per console app, its name, domain, session length and
  `mfa_config` (null = inherits the organisation). Whitelisted fields only; policies, e-mail lists and ids are never
  returned. It reads through `ACCESS_READ_TOKEN`, which needs "Access: Apps and Policies Read" for the apps and
  "Access: Organizations Read" for the organisation. Without the latter the tool still returns the apps and reports
  `organization.unavailable`; the failure is logged. Every call is written to `inspect_reads`; it is not counted in the
  console call limit because it talks to the Cloudflare API, not to a console host.
  The acceptance check only gets this tool when the project's ops channel points at `<hub>/mcp/inspect` and its
  `policy.read_tools` contains `access_config` (acceptCheck passes only those, and `toolsetFor` disables the rest). It is
  added to the request-tracking channel's `read_tools` with `handover_project` after deploy; this is data, not code.
