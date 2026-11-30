# Docker for cloud sessions (RT-1042)

Cloud sessions have no Docker daemon and reach the internet only through an HTTPS proxy (docs/CLOUD_IMAC_ONLY.md).
They use one shared Docker host on Fly instead of the iMac.

## What it is

- Fly app `rt-docker-host`, org `app-151`, region `iad`, one machine `shared-cpu-4x` with 4 GB RAM (+2 GB swap) and
  volume `docker_data` (20 GB) at `/data`, which holds the Docker image cache across stops.
- Image: `docker:29-dind` plus chisel 1.12.0 (`deploy/docker-host/`). `dockerd` listens on loopback only
  (`127.0.0.1:2375` and the unix socket); pulls go through `mirror.gcr.io` so the shared Fly egress IP does not hit
  Docker Hub's anonymous rate limit. Images unused for 7 days are pruned daily.
- The one way in is chisel over HTTPS (`https://rt-docker-host.fly.dev`, Fly terminates TLS): user/password
  (`DOCKER_TUNNEL_AUTH`), server key pinned by `DOCKER_TUNNEL_FINGERPRINT`, and the server allows only
  `127.0.0.1:2375` and the published-port range `40000-40999`. Docker allocates container host ports from that range
  (`ip_local_port_range` is narrowed while dockerd starts, then the kernel's own ephemeral range moves above it).
- Why not TLS on 2376 with client certificates: the cloud proxy only passes HTTPS, and Testcontainers also needs the
  containers' mapped ports, so both ride one HTTPS tunnel.
- Auto-stop: Fly stops the machine when no tunnel is connected and starts it on the next connection (10-30 s).

## Cost (estimate, Fly prices 2026)

Machine about 0.03 USD per running hour (shared-cpu-4x, 4 GB); at about 40 hours a month that is 1.2 USD. Volume 20 GB
3.0 USD a month. Stopped rootfs a few cents. About 4-5 USD a month in total; it only grows with hours actually used.

## Use from a cloud session

Kit keys (projects that run Testcontainers: request-tracking, pad-order, harbor-membership, spa-membership,
acme-shiftwork, store-pos, acme-checkin, acme-einvoice, app-design-system): `DOCKER_TUNNEL_URL`, `DOCKER_TUNNEL_AUTH`,
`DOCKER_TUNNEL_FINGERPRINT`, `DOCKER_HOST=tcp://127.0.0.1:2375`, `TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1`,
`DOCKER_HOST_HOWTO`.

```bash
curl -fsSL https://rt.hubsite.example/cloud/docker-host.sh | bash -s up   # starts the tunnel in the background, waits for Docker
docker run --rm hello-world
dotnet test ...   # or go test / pnpm test: Testcontainers picks up DOCKER_HOST and TESTCONTAINERS_HOST_OVERRIDE
curl -fsSL https://rt.hubsite.example/cloud/docker-host.sh | bash -s down # optional; the machine stops itself when idle
```

The script downloads chisel (checksum checked) to `~/.local/bin`, uses `HTTPS_PROXY` when set, and writes
`~/.cache/rt-docker-host/env` (also appended to `CLAUDE_ENV_FILE` in a SessionStart hook).

Rules: the host is shared by every session. Do not `docker system prune` or remove containers you did not start; let
Testcontainers (Ryuk) clean up. Round trips go cloud -> Fly `iad`, so DB-heavy suites run slower than locally.

## Operate

- Deploy: `fly deploy -c deploy/docker-host/fly.toml --remote-only --depot=false` with `FLY_API_TOKEN_RT_DOCKER_HOST`
  (request-tracking kit, deploy token, 100 days) or `FLY_ORG_TOKEN`.
- Secrets on the app: `CHISEL_AUTH` (`rt:<password>`) and `CHISEL_KEY_FILE` (inline `ck-` key from
  `chisel server --keygen -`). Rotating the key changes the fingerprint: update `DOCKER_TUNNEL_FINGERPRINT` in every
  kit above. Rotating the password: update `DOCKER_TUNNEL_AUTH` in every kit.
- Health: `curl https://rt-docker-host.fly.dev/health` answers `OK`; `fly logs -a rt-docker-host` shows
  `dockerd up` and the fingerprint.
- Disk full: `fly ssh console -a rt-docker-host -C "docker system prune -af"`, or extend the volume.
