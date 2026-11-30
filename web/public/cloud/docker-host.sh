#!/usr/bin/env bash
# Docker for RT cloud sessions (RT-1042, docs/DOCKER_HOST.md). Served at __RT_PUBLIC_URL__/cloud/docker-host.sh.
#
# Cloud sessions have no Docker daemon and reach the internet only through an HTTPS proxy. This script opens a chisel
# tunnel over HTTPS to the shared Docker host (Fly app rt-docker-host in the hub's Fly org, stops itself when idle) and forwards
# the Docker API plus the host's published-port range to 127.0.0.1, so the docker CLI and Testcontainers work as if
# Docker ran locally. Needs the kit keys DOCKER_TUNNEL_URL, DOCKER_TUNNEL_AUTH and DOCKER_TUNNEL_FINGERPRINT.
#
#   curl -fsSL __RT_PUBLIC_URL__/cloud/docker-host.sh | bash -s up     # or: bash web/public/cloud/docker-host.sh up
#   . ~/.cache/rt-docker-host/env                                       # DOCKER_HOST, TESTCONTAINERS_HOST_OVERRIDE
#   bash docker-host.sh status | down
#
# The first call after an idle period waits for the Fly machine to start (about 10-30 s). It prints key names only.
set -euo pipefail

CHISEL_VERSION=1.12.0
CHISEL_LINUX_AMD64_SHA256=f3f180f1d93aa72cce4e6386f98cc06569a0146fbd65eb4423cf83e6434bcfe6
LO=${DOCKER_TUNNEL_PORT_LO:-40000}
HI=${DOCKER_TUNNEL_PORT_HI:-40999}
API_PORT=${DOCKER_TUNNEL_API_PORT:-2375}
STATE="${RT_DOCKER_STATE:-$HOME/.cache/rt-docker-host}"
BIN_DIR="$HOME/.local/bin"

die() { echo "rt-docker-host: $*" >&2; exit 1; }

chisel_bin() {
  if [ -n "${CHISEL_BIN:-}" ]; then echo "$CHISEL_BIN"; return; fi
  if [ -x "$BIN_DIR/chisel" ] && "$BIN_DIR/chisel" --version 2>/dev/null | grep -qx "$CHISEL_VERSION"; then
    echo "$BIN_DIR/chisel"; return
  fi
  local os arch url tmp want
  os=$(uname -s | tr '[:upper:]' '[:lower:]')
  case "$(uname -m)" in x86_64|amd64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) die "unsupported CPU $(uname -m)" ;; esac
  url="https://github.com/jpillora/chisel/releases/download/v${CHISEL_VERSION}"
  tmp=$(mktemp -d)
  curl -fsSL --retry 3 -o "$tmp/chisel.gz" "$url/chisel_${CHISEL_VERSION}_${os}_${arch}.gz" || die "cannot download chisel"
  if [ "$os/$arch" = linux/amd64 ]; then
    want=$CHISEL_LINUX_AMD64_SHA256
  else
    want=$(curl -fsSL "$url/chisel_${CHISEL_VERSION}_checksums.txt" | awk -v f="chisel_${CHISEL_VERSION}_${os}_${arch}.gz" '$2==f{print $1}')
  fi
  echo "$want  $tmp/chisel.gz" | sha256sum -c - >/dev/null 2>&1 || \
    [ "$(shasum -a 256 "$tmp/chisel.gz" 2>/dev/null | cut -d' ' -f1)" = "$want" ] || die "chisel checksum mismatch"
  mkdir -p "$BIN_DIR"
  gunzip -c "$tmp/chisel.gz" >"$BIN_DIR/chisel" && chmod 755 "$BIN_DIR/chisel"
  rm -rf "$tmp"
  echo "$BIN_DIR/chisel"
}

ping_docker() { curl -fsS --max-time 5 "http://127.0.0.1:$API_PORT/_ping" >/dev/null 2>&1; }

alive() { [ -f "$STATE/pid" ] && kill -0 "$(cat "$STATE/pid")" 2>/dev/null; }

write_env() {
  umask 077
  cat >"$STATE/env" <<EOF
export DOCKER_HOST=tcp://127.0.0.1:$API_PORT
export TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1
export TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/var/run/docker.sock
unset DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_CONTEXT
EOF
  if [ -n "${CLAUDE_ENV_FILE:-}" ] && ! grep -qs "rt-docker-host" "$CLAUDE_ENV_FILE"; then
    { echo "# rt-docker-host"; grep '^export' "$STATE/env"; } >>"$CLAUDE_ENV_FILE"
  fi
  echo "rt-docker-host: Docker ready. Load it with: . $STATE/env  (sets DOCKER_HOST, TESTCONTAINERS_HOST_OVERRIDE)"
}

up() {
  : "${DOCKER_TUNNEL_URL:?DOCKER_TUNNEL_URL is not in this kit (RT-1042)}"
  : "${DOCKER_TUNNEL_AUTH:?DOCKER_TUNNEL_AUTH is not in this kit (RT-1042)}"
  : "${DOCKER_TUNNEL_FINGERPRINT:?DOCKER_TUNNEL_FINGERPRINT is not in this kit (RT-1042)}"
  mkdir -p "$STATE" && chmod 700 "$STATE"
  if alive && ping_docker; then write_env; return; fi
  alive && kill "$(cat "$STATE/pid")" 2>/dev/null || true
  local bin proxy p
  bin=$(chisel_bin)
  local args=(client --keepalive 20s --max-retry-interval 10s --fingerprint "$DOCKER_TUNNEL_FINGERPRINT")
  proxy=${HTTPS_PROXY:-${https_proxy:-}}
  [ -n "$proxy" ] && args+=(--proxy "$proxy")
  args+=("$DOCKER_TUNNEL_URL" "127.0.0.1:$API_PORT:127.0.0.1:2375")
  for ((p = LO; p <= HI; p++)); do args+=("127.0.0.1:$p:127.0.0.1:$p"); done
  # AUTH goes through the environment so it never shows in ps.
  AUTH="$DOCKER_TUNNEL_AUTH" nohup "$bin" "${args[@]}" >"$STATE/chisel.log" 2>&1 &
  echo $! >"$STATE/pid"
  local i
  for ((i = 0; i < 90; i++)); do
    if ping_docker; then write_env; return; fi
    alive || { tail -n 20 "$STATE/chisel.log" >&2; die "tunnel exited"; }
    sleep 2
  done
  tail -n 20 "$STATE/chisel.log" >&2
  die "Docker API did not answer within 180 s"
}

down() {
  if alive; then kill "$(cat "$STATE/pid")"; echo "rt-docker-host: tunnel stopped (the Fly machine stops itself when idle)"; fi
  rm -f "$STATE/pid"
}

status() {
  if alive && ping_docker; then echo "rt-docker-host: up ($DOCKER_TUNNEL_URL)"; else echo "rt-docker-host: down"; return 1; fi
}

case "${1:-up}" in
  up) up ;;
  down) down ;;
  status) status ;;
  *) die "usage: docker-host.sh up|down|status" ;;
esac
