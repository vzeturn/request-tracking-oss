# ADR 0054 — Test service tokens through Cloudflare Access; console test identity pending the owner

Date: 2026-11-20 · Status: part 1 accepted (RT-0310); part 2 superseded by ADR 0058 (owner chose option 1). Amends ADR 0050
("the trusted-device view is not built") and the ADR 0047 rule "a capture session never signs anyone into a console"
only as far as part 1 goes; part 2 replaces that rule once the owner picks an option.

## Context

Before/after screenshots and acceptance checks of the consoles at `*.vendor.example` needed the owner's signed-in
browser. RT-0228 chose a test login for the AI; RT-0310 asks for a test service token per console Access app (90 days, in
the project's kit), one lowest-privilege test account per product, and a cloud headless browser reaching one page after
sign-in on PMS, Check-In, PDA Order, Spa and E-Invoice.

What the consoles accept today (read from each repo, 2026-11-20):

| Console | Sign-in on the console host | Roles a console session can have |
|---|---|---|
| PMS | Access SSO only (`/api/v1/auth/access/start`, e-mail claim); password login → 403 `CONSOLE_ACCESS_ONLY` | platform superadmin only |
| Check-In | Access SSO only (`/api/platform/auth/access`); password steps 404 | superadmin only |
| PDA Order | Access SSO only (`/platform/api/auth/access`); password login 404 `ACCESS_ONLY` | owner, admin, support, **viewer** |
| Spa | SPA uses Access SSO (superadmin only); `POST /api/auth/login` still answers on the host | staff roles incl. **viewer** (no 2FA) |
| E-Invoice | `/sso` only; password posts 404 `console_access_only` | platform super admin only |

Every verifier takes the `email` claim and returns nothing without it. A service-token Access JWT has no e-mail (only
`common_name` = the client id), so a service token passes Access but opens no console session.

## Decision

**Part 1 (done).** Each console Access app gets a reusable `non_identity` policy `RT cloud test service token (<project>)`
holding one token `rt-cloud-test-<project>` (90 days). Its id and secret live only in that project's cloud kit
(`CF_ACCESS_TEST_CLIENT_ID`, `CF_ACCESS_TEST_CLIENT_SECRET`, `CF_ACCESS_TEST_EXPIRES_AT`). See `docs/CONSOLE_TEST_ACCESS.md`.
A cloud session's headless browser sends the two `CF-Access-Client-*` headers and reaches each console's sign-in screen
and its unauthenticated machine paths. No console identity is created and the hub issues no OIDC code for it.

**Part 2 (owner).** Reaching a page behind the console sign-in needs a console identity for the token. Options put to
the owner in RT-0310:

1. Per console, a read-only `viewer` role (PDA Order and Spa have one; PMS, Check-In and E-Invoice need one) and the
   Access sign-in maps the service token's `common_name` to exactly one test viewer account, nothing else. Code and a
   deploy in five repos, each under its own approval rule.
2. Tenant-level pages only: a lowest-role test account per product signed in on a tenant host (PMS demo clerk, PDA
   Order tenant manager, Spa `viewer` on `bong.pms.id.vn`, E-Invoice `tenant_operator` in `dl-bench`). No code change,
   but these are not the platform consoles.
3. Stop at part 1: screenshots of the console up to its sign-in screen.

## Consequences

- A token opens one console's Access gate only; revoke it by deleting it in Zero Trust (or let it expire 2027-02-18).
- Until part 2 is decided, the post-sign-in view of a console still needs a person.
