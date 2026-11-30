#!/usr/bin/env bash
# Read-only preflight and terraform plan for the Hanoi stack (RT-1445, ADR 0155). Creates nothing, spends nothing.
#
#   scripts/vn-hanoi/plan.sh            offline checks: terraform fmt + validate, residency policy check
#   scripts/vn-hanoi/plan.sh --live     also read-only AWS checks (zone opt-in status, instance offerings) and `terraform plan`
#
# There is no apply here on purpose: applying needs the owner's PoC cost approval (see docs/vn-data-residency-aws-hanoi.md).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
TF_DIR="$HERE/../../infra/vn-hanoi/terraform"
LIVE=0
for a in "$@"; do
  case "$a" in
    --live) LIVE=1 ;;
    -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $a" ;;
  esac
done
guard_zone
TF="${TERRAFORM_BIN:-terraform}"
need "$TF"

log "terraform fmt -check"
"$TF" -chdir="$TF_DIR" fmt -check -recursive
log "terraform init (no backend, providers only) + validate"
"$TF" -chdir="$TF_DIR" init -backend=false -input=false >/dev/null
"$TF" -chdir="$TF_DIR" validate

if [ "$LIVE" = 1 ]; then
  need jq
  log "read-only: Local Zone status"
  aws_ ec2 describe-availability-zones --all-availability-zones --zone-names "$VN_ZONE" \
    --query 'AvailabilityZones[0].[ZoneName,OptInStatus,ZoneType,GroupName]' --output text
  log "read-only: instance types offered in $VN_ZONE (needs the zone group opted in)"
  aws_ ec2 describe-instance-type-offerings --location-type availability-zone --filters "Name=location,Values=$VN_ZONE" \
    --query 'InstanceTypeOfferings[].InstanceType' --output text | tr '\t' '\n' | sort | head -40 || true
  log "terraform plan (read-only; -lock=false because state is local)"
  "$TF" -chdir="$TF_DIR" plan -input=false -lock=false
else
  log "offline only; add --live for the read-only AWS checks and the plan"
fi
log "plan.sh finished: nothing was created"
