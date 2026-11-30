#!/usr/bin/env bash
# Backups that stay in Vietnam (RT-1445, ADR 0155). Dry-run by default; --apply executes.
#
#   scripts/vn-hanoi/backup.sh snapshot [--env poc] [--apply]     local EBS snapshot of the Postgres data volume (stays in Hanoi)
#   scripts/vn-hanoi/backup.sh prune --keep N [--apply]           delete local snapshots beyond the newest N
#   scripts/vn-hanoi/backup.sh dump [--apply]                     logical dump, age-encrypted, to the Hanoi directory bucket
#   scripts/vn-hanoi/backup.sh offsite [--apply]                  second copy at another VN provider (S3-compatible, e.g. VNG vStorage)
#
# Exit: 0 ok | 1 refused or failed. Never prints the database password, the age key or provider keys.
# Offsite env (values come from the environment, never from this file): VN_OFFSITE_ENDPOINT, VN_OFFSITE_BUCKET,
# AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY for that provider (set them only for the offsite command), AGE_RECIPIENT (public key).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

CMD="${1:-}"; [ $# -gt 0 ] && shift
ENV_NAME=poc; KEEP=14
while [ $# -gt 0 ]; do
  case "$1" in
    --env) ENV_NAME="$2"; shift 2 ;;
    --keep) KEEP="$2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done
case "$KEEP" in ''|*[!0-9]*) die "--keep must be an integer" ;; esac
[ "$KEEP" -ge 1 ] || die "--keep must be >= 1"
guard_zone
NAME="$VN_PREFIX-$ENV_NAME"

pgdata_volume() {
  if [ "$APPLY" = 1 ]; then
    aws_ ec2 describe-volumes --filters "Name=tag:Name,Values=$VN_PREFIX-pgdata" "Name=availability-zone,Values=$VN_ZONE" \
      --query 'Volumes[0].VolumeId' --output text
  else
    echo "<pgdata-volume-id>"
  fi
}

case "$CMD" in
  snapshot)
    VOL=$(pgdata_volume)
    [ "$VOL" != None ] || die "pgdata volume not found in $VN_ZONE"
    # --location local keeps the snapshot in the Local Zone; the residency-guard IAM policy denies the regional form.
    mut aws_ ec2 create-snapshot --volume-id "$VOL" --location local \
      --description "$NAME pgdata" \
      --tag-specifications "ResourceType=snapshot,Tags=[{Key=Name,Value=$NAME-pgdata},{Key=Kind,Value=local}]"
    ;;
  prune)
    if [ "$APPLY" = 1 ]; then
      OLD=$(aws_ ec2 describe-snapshots --owner-ids self --filters "Name=tag:Name,Values=$NAME-pgdata" \
        --query "sort_by(Snapshots,&StartTime)[:-$KEEP].SnapshotId" --output text)
      for id in $OLD; do [ "$id" = None ] || mut aws_ ec2 delete-snapshot --snapshot-id "$id"; done
    else
      log "[dry-run] delete every local snapshot tagged $NAME-pgdata older than the newest $KEEP"
    fi
    ;;
  dump)
    need age
    [ -n "${AGE_RECIPIENT:-}" ] || die "AGE_RECIPIENT (age public key) is required"
    STAMP=$(date -u +%Y%m%dT%H%MZ)
    KEY="dump/$NAME-$STAMP.sql.age"
    if [ "$APPLY" = 1 ]; then
      BUCKET=$(aws_ s3api list-directory-buckets --query "Buckets[?starts_with(Name, '$NAME-backup--')]|[0].Name" --output text)
      [ "$BUCKET" != None ] || die "backup bucket not found"
      # Runs on the db host (SSM) or from a host that can reach Postgres; the dump never touches a laptop disk unencrypted.
      pg_dump --format=custom --no-owner "${DATABASE_URL:?DATABASE_URL is required}" | age -r "$AGE_RECIPIENT" \
        | aws_ s3api put-object --bucket "$BUCKET" --key "$KEY" --body /dev/stdin >/dev/null
      log "dump stored as $KEY"
    else
      log "[dry-run] pg_dump | age -r <recipient> | aws s3api put-object --bucket $NAME-backup--apse1-han1-az1--x-s3 --key $KEY"
    fi
    ;;
  offsite)
    : "${VN_OFFSITE_ENDPOINT:?VN_OFFSITE_ENDPOINT is required (S3-compatible endpoint of the second Vietnam provider)}"
    : "${VN_OFFSITE_BUCKET:?VN_OFFSITE_BUCKET is required}"
    case "$VN_OFFSITE_ENDPOINT" in https://*) ;; *) die "VN_OFFSITE_ENDPOINT must be https://" ;; esac
    if [ "$APPLY" = 1 ]; then
      BUCKET=$(aws_ s3api list-directory-buckets --query "Buckets[?starts_with(Name, '$NAME-backup--')]|[0].Name" --output text)
      LATEST=$(aws_ s3api list-objects-v2 --bucket "$BUCKET" --prefix dump/ --query 'sort_by(Contents,&LastModified)[-1].Key' --output text)
      [ "$LATEST" != None ] || die "no dump to copy"
      TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
      aws_ s3api get-object --bucket "$BUCKET" --key "$LATEST" "$TMP/dump.age" >/dev/null
      # Second client call: credentials in the environment are the OFFSITE provider's, so bypass the Singapore pin.
      "$AWS_BIN" --endpoint-url "$VN_OFFSITE_ENDPOINT" s3 cp "$TMP/dump.age" "s3://$VN_OFFSITE_BUCKET/$LATEST" --only-show-errors
      log "offsite copy stored as $LATEST"
    else
      log "[dry-run] copy the newest dump from the Hanoi bucket to s3://$VN_OFFSITE_BUCKET via $VN_OFFSITE_ENDPOINT"
    fi
    ;;
  *) die "usage: backup.sh snapshot|prune|dump|offsite [--env E] [--keep N] [--apply]" ;;
esac
