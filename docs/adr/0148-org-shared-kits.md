# ADR 0148: Organisation-wide shared kits; a daily check that renews with root keys or asks the owner (RT-1304)

- Status: accepted (2026-11-26). Extends ADR 0044 (cloud kit), ADR 0051 (kit as primary key source), ADR 0101 (Vault-held
  kits), ADR 0107 (org-level grant) and ADR 0134 (daily kit-expiry sweep).

## Context
- 25 project kits held 554 names; most were copies of the same few values (one GH_TOKEN in 19 kits, one Cloudflare token
  in 15, the Fly org token in 4, the AWS pair in 6). A rotation had to reach every copy, a new project started with an
  empty kit (wifi-hub, shared-core, sr-vigil, network-operations) and sessions stalled on a key that existed elsewhere.
- Owner (2026-11-26): design keys for the whole organisation to stop the sprawl; every project of an organisation uses
  the organisation's keys; a key is valid at least 30 days; once a day check the keys, renew with a root key what can be
  renewed and ask the owner for a new key where nothing here can renew it.
- Renewing Fly tokens of the owner's personal Fly organisation depended on the iMac watcher, which is switched off.

## Decision
- **Shared scopes are kits**: `cloud_kits` rows with the ids `_shared` (every project) and `_org-<org id>` (every
  project of that organisation). Migration 0135 drops the foreign key of `cloud_kits` and `cloud_kit_log` to
  `projects`; `setCloudKit` accepts a project id or a shared scope whose organisation exists. They are stored, sealed,
  held in Vault (`kv/projects/_shared/kit`, inside the existing AppRole policies) and logged exactly like a project kit.
- **Layering**: what a holder of a project reads is `_shared`, then `_org-<org>`, then the project's own kit, the more
  specific name winning. Applied to `cloud_secrets` (session), kit keys (`/cloud/kit.sh`), `get_cloud_kit pull` (the
  iMac gets the same set; `own=true` returns the project's own kit only), the pass's `secret_names`, the cloud prep
  and the needs manifest. Hub-only names stay filtered by `sessionView`. Hub-internal readers of a project's own
  channel keys (ops transport, MCP access) keep reading the project kit only.
- **No copies of shared keys**: `supplyFromKits` counts an inherited name as supplied without writing it into the
  project kit and never copies out of a shared scope.
- **Fly org tokens by organisation**: every `FLY_ORG_TOKEN` / `FLY_ORG_TOKEN_<ORG>` of the kits is a root for minting
  app deploy tokens; with `FLY_ORG_TOKEN_PERSONAL` in `_shared` the hub renews personal-org app tokens itself
  (`renewStrategyOf` no longer returns `imac_fly`).
- **Daily check** (the existing cron sweep, once per Vietnam day, shared scopes included): a key the hub can renew (Fly
  app token from the org token, Cloudflare token) is renewed when revoked or within 30 days of expiry and must then last
  90 days; a key nothing here can renew (third-party, GitHub, Sentry, AWS, Fly org token) that is revoked or within
  `alert_before_days` (default now 30) of expiry files one request **held for the owner** ("Cần chủ dự án cấp khoá
  mới: ..."), on the project, or on request-tracking for a shared scope. A failed root renewal still goes to a session.

## Consequences
- One place per shared key: a rotation is one write; a new project of an organisation has working keys at once.
- A project may still override a name in its own kit (for example a narrower token).
- Secrets with no probe and no recorded expiry (most third-party keys) stay `static`: the sweep cannot see them fail.
  Record an expiry with `kit_expiry_status set_expiry` to have them watched.
- A Fly org token cannot be renewed by the hub (it needs a signed-in Fly user): it is asked of the owner 30 days ahead.
