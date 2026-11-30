# ADR 0058 — Console test viewer: the Access service token signs in as one read-only account

Date: 2026-11-20 · Status: accepted (owner, RT-0310) · Replaces: part 2 of ADR 0054 and the ADR 0047 rule "a capture
session never signs anyone into a console" for the five platform consoles below.

## Context

ADR 0054 part 1 gave each console Access app a 90-day test service token in the project's kit, which reaches the
console's sign-in screen and nothing behind it: a service-token Access JWT carries no `email`, and every console maps
only an e-mail to a platform superadmin. ADR 0054 part 2 put three options to the owner. On 2026-11-20 the owner chose
option 1: a read-only `viewer` role in each console, and the token mapped to exactly one test viewer account.

## Decision

- Each console (PMS, Check-In, PDA Order, Spa, E-Invoice) reads two settings, a test client id and a test viewer
  e-mail, set both or neither. An Access assertion **without** an e-mail whose `common_name` equals the client id signs
  in as the account with the test viewer e-mail, and only when that account is active and holds exactly the viewer
  role (PMS `viewer`, Check-In `viewer`, PDA Order `viewer`, Spa `viewer`, E-Invoice `platform_viewer`). Anything else
  is refused and audited; a success is audited as a service-token sign-in.
- A viewer session is read-only: every write on the console API answers 403. A person's e-mail still opens
  superadmin accounts only; the token never opens a superadmin.
- The account is `rt-test-viewer@vendor.example` on every console, created with the product's own ops tool, never a
  real person's account and never a superadmin.
- Code: SEA-PMS #591, SeaCheckin #148, LGC-PadOrder #243, SPA-MEMBERSHIP #274, App-EINVOICE #105. Each is merged,
  deployed and switched on by that project's own cloud session with its own kit (RT-0334 to RT-0338), under that
  repo's deploy approval rule.
- A capture or acceptance session may sign into these consoles only this way. The ADR 0047 rule still holds for every
  other console and for any person's identity.

## Consequences

- One leaked token opens one console, read-only, as one account. Revoke by deleting the token in Zero Trust, or by
  clearing either setting (the feature turns off).
- Reads sent as POST are refused for the viewer in consoles that decide read-only by HTTP method; screens that need
  such reads show an error to the viewer.
- GET routes that could expose secrets must stay admin-only; each repo reviews them before switching the setting on.
- Renewing the token every 90 days also means updating the console's test client id setting.
