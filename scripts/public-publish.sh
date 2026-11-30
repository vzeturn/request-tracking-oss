#!/usr/bin/env bash
# RT-1541: push the current public export to the public repository as one new commit (the private history never leaves).
# Usage: scripts/public-publish.sh <public remote url> [--dry-run] [--skip-tests] [--message "text"]
#   RT_PUBLIC_REMOTE may hold the remote instead of the first argument.
# Steps: public-verify (export, install, typecheck, build, tests, run) into a temp dir -> clone the public repo ->
# replace its tree with the export -> commit -> push. --dry-run stops before the push and prints the change summary.
set -euo pipefail

REMOTE="${RT_PUBLIC_REMOTE:-}"
DRY=0
MESSAGE=""
VERIFY_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --skip-tests) VERIFY_ARGS+=(--skip-tests) ;;
    --message) shift; MESSAGE="${1:-}" ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) REMOTE="$1" ;;
  esac
  shift
done
[ -n "$REMOTE" ] || { echo "usage: $0 <public remote url> [--dry-run] [--skip-tests] [--message text]" >&2; exit 2; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rt-public-publish.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

cd "$ROOT"
[ -z "$(git status --porcelain)" ] || { echo "working tree is dirty: commit first" >&2; exit 1; }
SOURCE="$(git rev-parse --short HEAD)"

node scripts/public-verify.mjs --out "$WORK/export" ${VERIFY_ARGS[@]+"${VERIFY_ARGS[@]}"}

git clone --quiet "$REMOTE" "$WORK/public"
# The export is a git checkout of its own: take its tracked files only (no node_modules, no local state).
git -C "$WORK/public" rm -r --quiet --ignore-unmatch . >/dev/null
git -C "$WORK/export" ls-files -z | (cd "$WORK/export" && tar --null -T - -cf -) | tar -xf - -C "$WORK/public"
git -C "$WORK/public" add -A

if git -C "$WORK/public" diff --cached --quiet; then
  echo "public repository is already up to date"
  exit 0
fi
git -C "$WORK/public" diff --cached --stat | tail -n 15
if [ "$DRY" = 1 ]; then
  echo "dry run: nothing pushed"
  exit 0
fi
# The author of the public commit is the export's own (never a private address).
NAME="$(git -C "$WORK/export" log -1 --format=%an)"
EMAIL="$(git -C "$WORK/export" log -1 --format=%ae)"
git -C "$WORK/public" -c user.name="$NAME" -c user.email="$EMAIL" commit --quiet -m "${MESSAGE:-Sync with upstream ($(date -u +%Y-%m-%d))}"
git -C "$WORK/public" push --quiet origin HEAD
echo "pushed $(git -C "$WORK/public" rev-parse --short HEAD) to $REMOTE (from private $SOURCE)"
