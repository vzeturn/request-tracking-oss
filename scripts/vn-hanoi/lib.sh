#!/usr/bin/env bash
# Shared helpers for the Hanoi Local Zone scripts (RT-1445, ADR 0155). Source it; do not run it.
# bash 3.2 compatible (the iMac ships 3.2): no associative arrays, no mapfile.
# Dry-run is the default: a mutating call is only printed. Pass --apply to a script to execute it.

VN_REGION="${VN_REGION:-ap-southeast-1}"   # control plane of the Local Zone (Singapore); data lives in the zone
VN_ZONE="${VN_ZONE:-ap-southeast-1-han-1a}"
VN_PREFIX="${VN_PREFIX:-rt-vn}"
APPLY=0
AWS_BIN="${AWS_BIN:-aws}"
SLEEP_BIN="${SLEEP_BIN:-sleep}"

log() { printf '%s\n' "$*" | redact >&2; }
die() { log "error: $1"; exit "${2:-1}"; }

# Never print a 12-digit AWS account id, an access key id or a secret-looking value.
redact() { sed -E -e 's/[0-9]{12}/<acct>/g' -e 's/(AKIA|ASIA)[A-Z0-9]{16}/<key>/g'; }

need() { command -v "$1" >/dev/null 2>&1 || die "missing tool: $1"; }

# Every AWS call is pinned to the parent region; AWS_REGION/AWS_DEFAULT_REGION in the environment cannot redirect it.
aws_() { AWS_REGION="$VN_REGION" AWS_DEFAULT_REGION="$VN_REGION" "$AWS_BIN" --region "$VN_REGION" "$@"; }

# Mutating call: printed in dry-run, executed with --apply.
mut() {
  if [ "$APPLY" = 1 ]; then
    log "+ ${*/#aws_/aws}"
    "$@"
  else
    log "[dry-run] ${*/#aws_/aws}"
  fi
}

# Reads (describe-*) run only with --apply: dry-run never touches AWS, so it works offline and without credentials.

guard_zone() {
  case "$VN_ZONE" in
    ap-southeast-1-han-1a) ;;
    *) die "VN_ZONE must be ap-southeast-1-han-1a (Hanoi); got '$VN_ZONE'" ;;
  esac
  case "$VN_REGION" in
    ap-southeast-1) ;;
    *) die "VN_REGION must be ap-southeast-1 (parent of the Hanoi Local Zone); got '$VN_REGION'" ;;
  esac
}
