# 0134. Every key in a kit has an expiry, a probe and a renewal path (RT-1083)

Status: accepted (AI within authority, 2026-11-24; owner asked that kit tokens last 1-3 months and renew themselves)

## Context
On 2026-11-24 `sea-pms/FLY_API_TOKEN` was found revoked only by a manual check, and the kit still held the token of a
deleted app (`sea-pms-demo`). Nothing recorded when a key expires, how to test it or who renews it.

## Decision
- **Ledger.** Table `kit_key_meta` (migration 0121, names only): project, name, kind, expires_at, last_checked_at,
  last_status (`ok | expiring | revoked | app_gone | unknown`), renew_strategy, note. Kinds come from the name
  (`kindOf`): `fly_app`, `fly_org`, `cloudflare_api`, `cf_access_service`, `vault`, `kit_key`, `third_party`, `unknown`.
- **Policy.** Setting `kit_expiry_policy` (JSON, no deploy to change): renew below 30 days, a renewed key must last 90+
  days, report a key nobody renews 14 days ahead.
- **Daily sweep** (cron job `kit_expiry`, once per Vietnam day; `kit_expiry_status run=true` forces it). Probes:
  Fly app token = Machines API on its app (200 ok, 401 revoked, 404 app gone) and the macaroon's ValidityWindow caveat
  for the expiry; Fly org token = GraphQL `viewer`; Cloudflare = `/user/tokens/verify` (status, expires_on); Vault secret ids =
  the dry-run of `vaultRotation` (days left). A network error reads `unknown`, never `revoked`, so a flaky provider renews nothing.
- **Renewal by the hub.** Fly app token: minted from a kit's `FLY_ORG_TOKEN` (`flyMint`), tried against the app, accepted only
  if it lasts 90+ days, then merged into the kit. Cloudflare token: a replacement with the same policies and a 100-day expiry is
  created, proven with verify, stored, and only then is the old one deleted by id. Vault ids stay with `vaultRotation`.
- **App gone.** A Fly token whose app returns 404 is removed from the kit and the ledger (`removeKitSecrets`, logged as a kit remove).
- **Keys nobody renews** (third-party, or a hub renewal that failed, or an iMac/Vault key past 14 days): one request per key
  (`fileProposal`, origin ai_grant, repeated sweeps add none while it is open); the session that takes it calls
  `request_capability` for the new key. Expiry of a third-party key is recorded by hand with `kit_expiry_status set_expiry`.
- **iMac.** Keys of the owner's personal Fly org (`rt-kiro-proxy`, `sea-hl-hub`; org tokens and a `FLY_API_TOKEN` without an app suffix are never replaced automatically, only reported) are `imac_fly`: the watcher
  (`agent/kit_expiry.py`, once a day) mints a 100-day token with flyctl, proves it with `fly status`, stores it with
  `set_cloud_kit merge`.
- **Cloud.** `cloud_secrets` answers `expiry_warnings` (names and dates) when the kit has an expiring, revoked or gone key.
- **MCP.** `kit_expiry_status {project?, run?, set_expiry?}` shows the table, worst first, with counts per status.

## Limits (stated, not hidden)
- A Fly deploy token cut from an org token by attenuation shares the org token's root: it cannot be revoked one by one, and
  it lives no longer than the org token. The old token is overwritten in the kit; it dies when the org token is rotated.
- The ValidityWindow caveat type (0, `[notBefore, notAfter]`) is taken from superfly/macaroon; a token whose caveats do not
  read that way is `expiry unknown`, not expired (probe for revocation still works).
- A Cloudflare token the account itself owns (not a user token) has no `/user/tokens/verify`: its 401 reads `revoked` and files a request, which is a false alarm to dismiss; 403 reads `unknown`.
- App gone is trusted only for `FLY_API_TOKEN_<APP>` (app from the name) and never empties a kit: the last key is reported instead.

## Consequences
One table answers "which key dies when"; a revoked or expiring key becomes a renewal or a request before a session trips on it.

## Addendum (RT-1170): no key stays "unknown" without a reason
- Kinds `config` (address, id, path, DSN, user: not a credential, status `ok`, never expires) and `provider_key` (Discord bot, Anthropic, PostHog, Stripe: one read-only call, `probeProviderKey`). A secret with neither probe nor provider expiry (own passwords, JWT/HMAC secrets, CF Access test secrets) is status `static`: known to have no automatic check, expiry recordable with `set_expiry`. `unknown` is left for keys whose probe failed or could not read the value.
- `kit_expiry_status rotate {project, name}` renews one Fly app or Cloudflare token now (proven before stored, value never returned).
