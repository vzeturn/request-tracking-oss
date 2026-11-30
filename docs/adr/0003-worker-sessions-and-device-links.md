# 0003 — The Worker keeps its own sessions; Access only proves the e-mail at /login

Status: Accepted (2026-11-17). Supersedes the sign-in part of 0001.

## Context
The owner wants their own machines to open the tracker with no one-time code at all, while partner staff
keep signing in by e-mail code about once a month. Cloudflare Access cannot remember a device without an
identity check, and trusting a network address would make everyone on that network an owner.

## Decision
- Cloudflare Access protects only `/login`. There the Worker verifies the Access token, checks the `users`
  table and issues its own session cookie (`rt_session`, HttpOnly, Secure, SameSite=Lax) valid 30 days.
- The rest of the host bypasses Access; every `/api/*` call needs a live session. The SPA shell is public
  and holds no data.
- An owner can make a one-time device link (`/device/<code>`, 24 hours). Opening it gives that browser a
  one-year session as that owner. Links and sessions are stored as SHA-256 hashes only; sessions are listed
  and revocable on the admin page. `scripts/device-link.sh` makes the first link.
- Deactivating a user ends their access at once, because the user row is checked on every request.

## Consequences
The Worker now owns session security (random 256-bit tokens, hashes at rest, origin check on writes).
A device link is a bearer credential until used: whoever opens it first becomes the owner on that browser,
so links are single-use and short-lived. The three per-path Access bypass apps are gone.
