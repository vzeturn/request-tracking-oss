# ADR 0040 — One sign-in for Acme platform consoles: Cloudflare Access + Touch ID

Status: accepted, 2026-11-19 (owner decision in RT-0228; revised the same day: "we already use Cloudflare, pick the
best option")

## Context
Acme's superadmins (someone@example.com, someone@example.com) sign in separately to five platform
consoles (Check-In, Spa Membership, PMS, E-Invoice, PadOrder), partly with a shared account (SML). The owner asked for
zero trust with a device verified once by e-mail and valid for a month, and allowed a safer design if the experience
stays excellent. An e-mail link alone would make the mailbox, or a stolen cookie, enough for superadmin everywhere.

Owner choices: device passkey on top of e-mail; **one superadmin account per person** (SML kept as break-glass).
A first draft made the hub an OpenID Connect provider. Cloudflare Access (already used by the hub's `/login`)
now does the same natively — e-mail one-time PIN, **independent MFA with Touch ID / Face ID / security keys bound
to the device (CF_Device cookie)**, single sign-on across every app of the team domain, session revocation by API —
so we use it instead of writing and guarding our own identity provider.

## Decision

### Cloudflare Access (team `wnzapp`)
- One self-hosted Access application per console admin host, plus the hub's `/login` already there.
- Policy **Acme superadmins**: Include the two e-mails (and the owner's); identity = One-time PIN (e-mail).
- **Independent MFA** on these apps: methods `biometrics`, `security_key` and (RT-0454, 2026-11-21) `totp`; MFA
  duration **720h (30 days)**. TOTP (Google/Microsoft Authenticator on a phone) is for computers without Touch ID /
  Windows Hello and without a security key; it is weaker against phishing than WebAuthn, so biometrics stays the
  recommended choice where the device has it.
  First visit on a device: e-mail code → enrol Touch ID in the App Launcher → done. Later: nothing, until 30 days
  pass, then one e-mail code + one Touch ID.
- Application session 30 days; the team-domain session gives single sign-on: signed in once, every console opens
  without a prompt.
- Owner-only break-glass policy keeps SML reachable; it still needs Access.

### Consoles (each project, RT-0229..RT-0233)
- The console trusts the `Cf-Access-Jwt-Assertion` header: verify RS256 signature against
  `https://wnz0pp.0lou00l0r00000ss.0om/cdn-cgi/access/certs`, `aud` = that app's AUD, `iss`, `exp` (the hub's
  `src/auth.ts` is the reference). The verified e-mail maps to that person's own superadmin account → session
  created, **no password**. No mapping → refusal page.
- One superadmin account per e-mail, created without a usable password; MFA is Access's. SML keeps password + MFA,
  for break-glass only.
- Every superadmin action is audited with the e-mail.

### Hub
- **Thư viện dự án → Mở trang quản trị** opens the console's admin URL; Access single sign-on lets the person in.
- **Cắt phiên**: org admins (and the owner) can revoke a person's Access sessions on every app at once through the
  Access API (`revoke_user`), e.g. when a device is lost; audited in `library_actions`.
  Implemented in 1.49.0: card "Phiên đăng nhập bảng quản trị" on the library index (org admins see their organisation,
  the owner every organisation; test accounts hidden). Same guard as account actions: reason ≥ 5 characters, fresh
  step-up, 20 admin actions per hour shared with them, audit row (`project_id = 'access'`, `action =
  'revoke_sessions'`) written before the call and settled `ok`/`failed`, Discord notice. The Worker holds secret
  `ACCESS_REVOKE_TOKEN`, an API token limited to "Access: Organizations Revoke" (it can do nothing else), and var
  `CF_ACCOUNT_ID`; without them the action answers 503 `NOT_CONFIGURED`, a Cloudflare refusal answers 502
  `ACCESS_REFUSED`.
- **Zero-trust accounts (RT-0228, 1.50.0)**: the library's people card replaces password/MFA handling for platform
  accounts. Per person it shows the consoles their e-mail may open (Access apps whose allow policy names the e-mail or
  its domain), whether they have enrolled, last sign-in, and on demand their live sessions per console, last seen
  (country, sign-in method, masked IP) and recent failed sign-ins. "Lấy link tin cậy" hands the admin the console
  links, the App Launcher and the Touch ID enrolment link (`/AddMfaDevice`) to send the person: opening one on a
  device, entering the e-mail code and Touch ID makes that device trusted for the session length. The project's
  platform tab no longer offers password/MFA actions. Read through secret `ACCESS_READ_TOKEN` (Access: Users Read,
  Apps and Policies Read, Policies Read only); without it the card still lists people and cuts sessions. Access has no
  API to list a person's enrolled authenticators, so removing one Touch ID key stays in the Cloudflare dashboard; a
  lost device is handled by "Cắt phiên" (the device then needs the e-mail code again).
- Step-up for sensitive actions stays as ADR 0039 (passkey on the hub, e-mail code fallback).

## Consequences
- Day to day: no passwords; one e-mail code + one Touch ID per device per month; any console in one click.
- The mailbox alone is not enough (Touch ID is bound to the enrolled device); a lost device is cut with one action.
- No identity code of our own to maintain; Access is part of the Cloudflare plan already in use (free up to 50
  users).
- Consoles that sit behind Access must keep their machine paths (APIs, agents, webhooks, MCP) on hosts or paths
  outside the Access app, or use service tokens.
- Enrolment steps for staff (Touch ID / Windows Hello, or an authenticator app on machines without them): [docs/CONSOLE_MFA_ENROL.md](../CONSOLE_MFA_ENROL.md).
