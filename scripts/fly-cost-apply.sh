#!/usr/bin/env bash
# RT-1446: apply the reviewed Fly cost changes from docs/fly-cost-optimization.md.
#
# DRY RUN BY DEFAULT: without --apply nothing is changed, every step only prints what it would run.
# Idempotent: each step reads the live state first and does nothing when the target state is already reached.
# Never deletes a volume of a data or database app and never touches a running production app unless a step is
# explicitly selected and its gate flag is given. Steps (see the doc, section "Apply script"):
#   shiftwork-db-stop          stop the paused ShiftWork database (needs --backup-proof DIR with DIR/shiftwork-db.verified)
#   inventory-standby-stop   stop the second acme-inventory machine (needs --include-review)
#   remove-builders          destroy the two stopped fly-builder-* apps; this also destroys their 50 GB build-cache volumes
#                            (needs --remove-builders; build cache only, fly recreates a builder on the next remote deploy)
#
# Usage: scripts/fly-cost-apply.sh [--apply] [--only step[,step]] [--backup-proof DIR] [--include-review] [--remove-builders]
# Token: FLY_API_TOKEN, or the access_token of ~/.fly/config.yml. It is never printed.
set -euo pipefail

APPLY=0
ONLY=""
PROOF_DIR=""
INCLUDE_REVIEW=0
REMOVE_BUILDERS=0

usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --dry-run) APPLY=0 ;;
    --only) ONLY="${2:?--only needs a value}"; shift ;;
    --backup-proof) PROOF_DIR="${2:?--backup-proof needs a directory}"; shift ;;
    --include-review) INCLUDE_REVIEW=1 ;;
    --remove-builders) REMOVE_BUILDERS=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

command -v flyctl >/dev/null || { echo "flyctl not found" >&2; exit 1; }
command -v jq >/dev/null || { echo "jq not found" >&2; exit 1; }

if [[ -z "${FLY_API_TOKEN:-}" ]]; then
  FLY_API_TOKEN="$(awk '/access_token/{print $2}' "$HOME/.fly/config.yml")"
fi
[[ -n "$FLY_API_TOKEN" ]] || { echo "no Fly token available" >&2; exit 1; }
export FLY_API_TOKEN

if [[ $APPLY -eq 1 ]]; then echo "MODE: APPLY"; else echo "MODE: dry-run (add --apply to change anything)"; fi

selected() { [[ -z "$ONLY" || ",$ONLY," == *",$1,"* ]]; }

act() {
  if [[ $APPLY -eq 1 ]]; then
    echo "+ $*"
    "$@"
  else
    echo "[dry-run] $*"
  fi
}

machines() { flyctl machines list -a "$1" --json; }

step_shiftwork_db_stop() {
  echo "== shiftwork-db-stop"
  if [[ -z "$PROOF_DIR" || ! -f "$PROOF_DIR/shiftwork-db.verified" ]]; then
    echo "SKIP: needs --backup-proof DIR with DIR/shiftwork-db.verified (a pg_dump restored and row-count compared, see the doc)"
    return 0
  fi
  local busy
  busy="$(for a in shiftwork-api shiftwork-web; do machines "$a" | jq -r '.[]|select(.state=="started")|.id'; done)"
  if [[ -n "$busy" ]]; then
    echo "SKIP: a ShiftWork app machine is running ($busy); the database is in use"
    return 0
  fi
  local ids id
  ids="$(machines shiftwork-db | jq -r '.[]|select(.state=="started")|.id')"
  if [[ -z "$ids" ]]; then echo "already stopped"; return 0; fi
  for id in $ids; do act flyctl machine stop "$id" -a shiftwork-db; done
  echo "undo: flyctl machine start <id> -a shiftwork-db (volume untouched)"
}

step_inventory_standby_stop() {
  echo "== inventory-standby-stop"
  if [[ $INCLUDE_REVIEW -ne 1 ]]; then
    echo "SKIP: needs --include-review (confirm acme-inventory keeps no state that only lives in memory, see the doc)"
    return 0
  fi
  local ids n last
  ids="$(machines acme-inventory | jq -r '[.[]|select(.state=="started")|.id]|sort|.[]')"
  n="$(printf '%s\n' "$ids" | grep -c . || true)"
  if [[ "$n" -lt 2 ]]; then echo "already at ${n} running machine"; return 0; fi
  last="$(printf '%s\n' "$ids" | tail -n1)"
  act flyctl machine stop "$last" -a acme-inventory
  echo "undo: flyctl machine start $last -a acme-inventory (autostart is on, so the proxy also wakes it under load)"
}

step_remove_builders() {
  echo "== remove-builders"
  if [[ $REMOVE_BUILDERS -ne 1 ]]; then
    echo "SKIP: needs --remove-builders (destroys the 50 GB build-cache volume of each stopped builder; nothing else)"
    return 0
  fi
  local app running
  for app in fly-builder-autumn-cloud-2472 fly-builder-golden-harborbird-901; do
    if ! flyctl apps list --json | jq -e --arg a "$app" '.[]|select(.Name==$a)' >/dev/null; then
      echo "$app: already gone"; continue
    fi
    running="$(machines "$app" | jq -r '.[]|select(.state!="stopped")|.id')"
    if [[ -n "$running" ]]; then echo "$app: SKIP, machine not stopped ($running)"; continue; fi
    act flyctl apps destroy "$app" -y
  done
}

selected shiftwork-db-stop && step_shiftwork_db_stop
selected inventory-standby-stop && step_inventory_standby_stop
selected remove-builders && step_remove_builders
echo "done"
