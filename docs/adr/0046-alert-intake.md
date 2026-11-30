# ADR 0046: Product alerts become incident requests

Date: 2026-11-20 · Status: accepted · Request: RT-0269 · Amended by ADR 0070 (no Discord forward; JSON body; signal sweep)

## Context

Products (Acme E-Invoice first, SEA-HLAPI next) post operational alerts straight to a Discord webhook. Nobody turns
them into work: the owner reported that E-Invoice raised problems on Discord while RT neither checked nor ticketed them
(an An Lâm VNPT backlog of 19 invoices surfaced only by hand as RT-0268).

## Decision

- Each project may have one alert hook: `POST /hooks/alerts/<project>/<key>`. The key (24 random bytes, base64url) is
  shown once by the MCP tool `set_alert_hook`; the hub keeps only its SHA-256 (`alert_hooks`, migration 0042). Unknown
  project or key answers 404.
- The body is the Discord webhook payload the products already send (`content`, `embeds`), so a product switches by
  changing one URL. The first line's `[CRITICAL|ERROR|WARNING|INFO]` tag sets severity (untagged = warning); a
  `tenant:` line scopes it.
- Warning and critical alerts open a bug request, already approved (`system:alerts`, owner-direct): critical →
  severity critical, priority urgent; warning → major, high. The description carries the raw alert and asks for the
  root cause, customer remediation, a fix against recurrence and verification on the running system.
- One incident per fingerprint (title with digits masked + tenant) while its request is open: repeats count, and add
  a comment at most hourly. After the request closes, the next alert opens a new request naming the previous one.
  At most 20 new incidents per project per day; beyond that alerts are only forwarded and logged.
- Info alerts are only forwarded.
- Every alert is then forwarded unchanged to the project's Discord webhook (sealed under `OPS_VAULT_KEY`). A failed
  forward answers 502 so the product retries; the retry lands on the open incident and only counts.

## Consequences

- Alerts reach the normal approved-request flow (watcher, cloud lane, standby dispatch) without a person relaying.
- Discord keeps receiving the same messages; if the hub is down, products' own retry/backoff applies.
- A noisy alert can still open up to 20 requests a day per project; tune the product's threshold instead of the cap.
