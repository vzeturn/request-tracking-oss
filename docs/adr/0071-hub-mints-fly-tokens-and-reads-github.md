# ADR 0071: The hub mints per-app Fly tokens and reads project knowledge from GitHub

Date: 2026-11-21 · Status: accepted · Request: RT-0485 · Amends: ADR 0017, RT-0482

## Context
Two jobs still ran only on the iMac watcher: minting `FLY_API_TOKEN_<APP>` for a kit, and pushing each project's
knowledge snapshot when a repository's HEAD moved. With the iMac off, a request asking for a deploy token waited on the
owner and the pre-review read stale knowledge. `flyctl tokens create deploy` (GraphQL `createLimitedAccessToken`) refuses
the org tokens in the kits ("Not authorized"), so the hub cannot simply call it.

## Decision
- Fly tokens are macaroons: a holder may narrow one offline by appending a caveat and chaining the tail
  (`HMAC-SHA256(tail, msgpack CaveatSet{caveat})`, github.com/superfly/macaroon). On `request_capability` of a
  `FLY_API_TOKEN_<APP>` no kit holds, the hub looks the app up with each kit's `FLY_ORG_TOKEN` (own kit, keyring, rest)
  and appends the caveat a real deploy token carries: `IfPresent{Apps{<app id>: rwcdC}, FeatureSet{builder, wg: rwcdC};
  else read}` (`src/services/flyMint.ts`). The output is byte-identical to `flyctl tokens attenuate`; Fly accepts it, it
  manages only that app, reads the rest of the org, and cannot create apps or read other apps' secrets (checked live).
- An hourly cron job `github_knowledge` reads each active project's default branch on GitHub with the keyring kit's
  `GH_TOKEN` and, when the commit differs, stores the same snapshot the watcher built (CLAUDE.md, README, CHANGELOG, ADR
  titles, tree, history; same redaction and size cap), at most 8 projects a run, round-robin.
- Cloud sessions deploy Fly apps with `--depot=false`: the Depot builder is blocked by the cloud proxy, Fly's builder works.

## Consequences
- No key need and no knowledge refresh waits for the iMac. A minted token lives as long as its org token (no shorter
  expiry is added) and shares its identity: revoking that org token on Fly revokes every token minted from it.
- The hub spends about 7 GitHub calls per changed project (4 JSON + up to 3 file reads) and two per unchanged one, at
  most 8 projects an hour in round-robin order (a stored cursor), so a repository that keeps failing cannot starve others.
- Like any key need since RT-0482/ADR 0069, any staff or agent session can get a deploy token for any app of an
  organization whose `FLY_ORG_TOKEN` sits in some kit; every supply is a kit write in `cloud_kit_log`.
