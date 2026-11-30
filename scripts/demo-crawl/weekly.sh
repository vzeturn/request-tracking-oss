#!/bin/bash
# Weekly demo crawl on the iMac (RT-1407, ADR 0152). Started by the LaunchAgent vn.example.rt-demo-crawl (Monday 09:30
# GMT+7, see install-launchagent.sh) or by hand. Keeps its own detached worktree of origin/master so it always runs the
# merged crawler and never touches a checkout someone works in, installs the locked dependencies, then runs the crawler
# under the machine-wide heavy-job lock. Hub access comes from ~/.claude.json (the iMac's rt MCP entry); test-account
# values come from the project kits and stay in memory. Local copies of the pictures are kept 28 days (R2 has them).
#
#   scripts/demo-crawl/weekly.sh [run.mjs arguments, e.g. --project pad-order]
# Env: RT_DEMO_CRAWL_REPO (git checkout to add the worktree from), RT_DEMO_CRAWL_HOME (worktree + output root).
set -euo pipefail

main() {
  local repo="${RT_DEMO_CRAWL_REPO:-$HOME/Projects/request-tracking}"
  local root="${RT_DEMO_CRAWL_HOME:-$HOME/Library/Caches/rt-demo-crawl}"
  local runner="$root/runner"
  local out="$root/out"
  mkdir -p "$root" "$out"
  echo "demo-crawl: start $(date -u +%Y-%m-%dT%H:%M:%SZ)"

  git -C "$repo" fetch --quiet origin master
  if [ -e "$runner/.git" ]; then
    git -C "$runner" checkout --quiet --force --detach origin/master
  else
    git -C "$repo" worktree prune
    git -C "$repo" worktree add --quiet --detach "$runner" origin/master
  fi
  echo "demo-crawl: runner at $(git -C "$runner" rev-parse --short HEAD)"

  cd "$runner"
  pnpm install --frozen-lockfile --prefer-offline --reporter=silent
  find "$out" -mindepth 2 -maxdepth 2 -type d -mtime +28 -exec rm -rf {} +

  local heavy="$HOME/.claude/scripts/heavy.sh"
  local status=0
  if [ -x "$heavy" ]; then
    "$heavy" node scripts/demo-crawl/run.mjs --out "$out" "$@" || status=$?
  else
    node scripts/demo-crawl/run.mjs --out "$out" "$@" || status=$?
  fi
  echo "demo-crawl: end $(date -u +%Y-%m-%dT%H:%M:%SZ) exit $status"
  return "$status"
}

main "$@"
