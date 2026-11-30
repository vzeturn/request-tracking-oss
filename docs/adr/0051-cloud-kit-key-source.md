# ADR 0051 — The hub's cloud kit is the primary key source; Fly tokens scoped per app

Date: 2026-11-20 · Status: accepted (RT-0308)

## Context

Since ADR 0044 (amended 2026-11-20) every key a cloud session needs sits in its project's cloud kit. The kit was
filled from files on the iMac (`full_kits.py`), so the iMac stayed the source: a key rotated on the iMac and not pushed
again left the cloud on the old one, and a key rotated by a cloud session never reached the iMac. Every kit with a Fly
app also carried an org-wide `FLY_ORG_TOKEN`, so any cloud session could create, change or delete any app of the org.

## Decision

- **The kit is the source.** Rotating a key means writing it into the kit (`set_cloud_kit` with `merge`, or `remove`
  to drop names); the iMac pulls it back with `get_cloud_kit {action: "pull"}` (CLI `agent/kit.py pull`) into
  `~/.config/rt-kits/<project>.env` (0600, outside git). `full_kits.py`-style full replacement is for first fill only.
- **Who reads values:** a cloud session reads its own project's kit through its pass (`cloud_secrets`); the owner and
  the iMac watcher (`agent:imac`) may pull any kit. The hub's own ops agent and partners may not.
- **Everything is logged by name, never value:** `cloud_kit_log` records replace, merge, remove, pull and cloud reads
  with actor and time; `get_cloud_kit {action: "log"}` shows it.
- **Fly tokens are per app.** A kit holds only `fly tokens create deploy -a <app>` tokens for the apps of that project
  (`FLY_API_TOKEN` = first app, `FLY_API_TOKEN_<APP>` for each). No kit holds an org token. Apps a cloud session needs
  for disposable machines (gate runners, cross-build, SQL proxy) are created once from the iMac with the org token and
  then handed over as deploy tokens; a deploy token can run and destroy machines inside its app, which is all a
  one-off build or gate needs.
- The org-wide Cloudflare token stays in the kits: Workers Scripts permission cannot be scoped to one script. Scoping
  it by zone is a later step.

## Consequences

- A rotation done anywhere (iMac script, cloud session, owner) lands in one place and is visible in the log.
- Creating a new Fly app needs the iMac or the owner (org token). Rare; listed in `docs/CLOUD_IMAC_ONLY.md`.
- Runbook: `docs/KEY_SOURCE.md`.
