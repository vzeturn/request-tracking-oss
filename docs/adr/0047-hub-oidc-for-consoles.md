# ADR 0047 — The hub signs people into the platform consoles (OIDC for Cloudflare Access)

Status: accepted, 2026-11-20 (owner decision in RT-0255). Supersedes the "Touch ID per device" part of ADR 0040; the
rest of ADR 0040 (Access in front of every console, one superadmin per e-mail, "Cắt phiên") stands.
Amended by ADR 0058 (2026-11-20, RT-0310): for the five platform consoles (PMS, Check-In, PadOrder, Spa, E-Invoice) the
rule "a capture session never signs anyone into a console" is replaced; the Access test service token signs in as one
read-only viewer account.

## Context
ADR 0040 put every Acme platform console behind Cloudflare Access with the e-mail one-time PIN and Touch ID. In use the
owner found two frictions: the links handed out carried paths (`/sso`, `/Home/platform`, `/api/v1/auth/access/start`),
and a new device still needed an e-mail code even when an admin had vouched for it. The owner asked for console links
that are only `https://<app>.vendor.example`, and for one link that, pasted into a browser, makes the device trusted at
once. The hub already has exactly that for itself: one-time device links that give a one-year session (ADR 0003).

## Decision
- The hub is an **OpenID Connect provider** (`/.well-known/openid-configuration`, `/oidc/authorize`, `/oidc/token`,
  `/oidc/jwks`, `/oidc/userinfo`) with a single client: Cloudflare Access of the team domain (Generic OIDC identity
  provider, callback `https://<team>/cdn-cgi/access/callback`, the only redirect accepted). Authorization code flow,
  optional PKCE S256, RS256 tokens signed with the private JWK in Worker secret `OIDC_SIGNING_KEY`; client secret in
  `OIDC_CLIENT_SECRET`, client id in var `OIDC_CLIENT_ID`. Codes live 60 s, are stored hashed and spent by one UPDATE.
- Whoever holds a live hub session (not a capture session) of an active user gets a code at once; without one the
  browser goes to `/login` (Access e-mail code, as before) and comes back. Which consoles a person may open is still
  decided by each Access app's policy; the hub only vouches for the e-mail.
- **Trust link** ("Lấy link tin cậy"): an organisation admin (or the owner) makes a one-time hub device link for a
  person in their organisation — fresh step-up, rate limit shared with the other admin actions, audit row
  `library_actions(project_id='access', action='trust_link')`. Opening it gives the device a one-year hub session and
  lands on `/consoles`, the list of that person's consoles. Console links are shown as the host only.
- The consoles' Access apps allow the hub as identity provider with instant auth (auto-redirect). The hub's own
  `/login` app keeps the e-mail one-time PIN (it is what the hub falls back to). SEA-PMS demo (real data, service
  token) keeps the one-time PIN next to the hub.
- Each console's home page sends a browser without a console session through its Access-protected SSO path, so the bare
  host is enough; tenant password sign-in on the same host is untouched.

## Consequences
- A device vouched for by an admin opens every console it is allowed without any e-mail code for a year; the link is a
  bearer secret (one use, 24 h) and is audited. A lost device: revoke its hub session (Quản trị → thiết bị, or
  deactivating the user) and "Cắt phiên" for the Access sessions.
- The hub is now part of the console sign-in path: if the hub is down, a person without a live Access session cannot
  reach a console until it is back (Access sessions already open keep working).
- Rotating `OIDC_SIGNING_KEY` invalidates nothing stored: tokens live 5 minutes and Access reads `/oidc/jwks` again.
