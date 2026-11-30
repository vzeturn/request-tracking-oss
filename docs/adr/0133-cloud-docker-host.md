# 0133. Cloud sessions get Docker from a shared Fly host (RT-1042)

Status: accepted (AI within authority, 2026-11-24; owner asked to move iMac-only work to the cloud)

## Context
Cloud sessions have no Docker daemon and only HTTPS egress through a proxy. Testcontainers suites (PadOrder
Infrastructure.Postgres with coverlet, Membership, Spa, ShiftWork, StorePos, Check-In) were parked on the iMac (RT-1028,
RT-1042). Running Postgres from apt works for some suites but not for code that starts its own containers.

## Decision
- One shared Docker host: Fly app `rt-docker-host` (org app-151, iad, shared-cpu-4x 4 GB, volume 20 GB image cache,
  auto-stop when idle, about 4-5 USD a month). dockerd listens on loopback only.
- Access is a chisel tunnel over HTTPS (auth + pinned server key, allowed targets: the Docker API and the published-port
  range 40000-40999), started by `web/public/cloud/docker-host.sh up`. The kit carries `DOCKER_TUNNEL_*`,
  `DOCKER_HOST=tcp://127.0.0.1:2375` and `TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1`, so Testcontainers runs unchanged.
- Docker is no longer a reason for `requires_imac`: the cloud brief and the cloud prep point Docker work at this host.
- TLS on 2376 with client certificates was rejected: the proxy passes only HTTPS and the mapped container ports must be
  reachable too.

## Consequences
DB-heavy suites are slower than on a local daemon (round trip to iad). The host is shared: sessions must not prune
other sessions' containers. Key or password rotation means updating the `DOCKER_TUNNEL_*` keys in every kit
(docs/DOCKER_HOST.md).
