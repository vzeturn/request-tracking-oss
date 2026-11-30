#!/bin/sh
# RT-1042: Docker host for RT cloud sessions.
# dockerd listens on loopback only. The one way in is the chisel tunnel on :8080 (Fly terminates TLS on 443): the
# client authenticates with CHISEL_AUTH, pins the server key (CHISEL_KEY_FILE) by fingerprint, and may only reach
# 127.0.0.1:2375 (Docker API) and the published-port range PUBLISH_PORT_LO..HI (Testcontainers mapped ports).
set -eu
: "${CHISEL_AUTH:?CHISEL_AUTH secret is missing}"
: "${CHISEL_KEY_FILE:?CHISEL_KEY_FILE secret is missing}"
LO=${PUBLISH_PORT_LO:-40000}
HI=${PUBLISH_PORT_HI:-40999}

mkdir -p /data/docker
# Docker picks random host ports from ip_local_port_range, read once when its port allocator starts. Narrow the range
# to the tunnelled one for dockerd, then move the kernel's own ephemeral ports above it so outgoing sockets
# (image pulls, tunnel dials) never take a port Docker wants to publish.
echo "$LO $HI" > /proc/sys/net/ipv4/ip_local_port_range
dockerd --host=unix:///var/run/docker.sock --host=tcp://127.0.0.1:2375 --tls=false \
  --registry-mirror=https://mirror.gcr.io --data-root=/data/docker >>/var/log/dockerd.log 2>&1 &
DOCKERD=$!
i=0
until docker info >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 120 ] || ! kill -0 "$DOCKERD" 2>/dev/null; then
    echo "rt-docker-host: dockerd did not start" >&2
    tail -n 50 /var/log/dockerd.log >&2
    exit 1
  fi
  sleep 0.5
done
# Allocate one port so the allocator has read the narrow range before the kernel range moves.
docker network inspect bridge >/dev/null
echo "$((HI + 1)) 60999" > /proc/sys/net/ipv4/ip_local_port_range
echo "rt-docker-host: dockerd up, publish range $LO-$HI"

# Prune at most once a day so the volume cache stays below its size (images not used for 7 days go).
( while true; do sleep 86400; docker system prune -af --filter "until=168h" >/dev/null 2>&1 || true; done ) &

umask 077
printf '{"%s":["^127[.]0[.]0[.]1:(2375|%s)$"]}\n' "$CHISEL_AUTH" "$(seq -s '|' "$LO" "$HI")" > /run/chisel-users.json
unset CHISEL_AUTH
exec chisel server --host 0.0.0.0 --port 8080 --authfile /run/chisel-users.json --keyfile "$CHISEL_KEY_FILE"
