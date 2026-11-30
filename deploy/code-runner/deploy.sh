#!/usr/bin/env bash
# Deploy the hub code runner (RT-1523, RT-1621). The build context is this folder, so the shared blue-green deploy
# scripts a ship gate calls (scripts/bluegreen-deploy.mjs, its canary and their cores) are copied into rt-deploy/ for the
# build and removed afterwards; the image keeps them read-only at /opt/rt-deploy.
#   ./deploy/code-runner/deploy.sh            # from anywhere; needs flyctl signed in to the Fly org that owns the app
# RT-1541: values of this deployment come from the environment or deploy/secrets/code-runner.env (git-ignored; this
# checkout first, then the main checkout of a worktree), never from the repo:
#   RUNNER_GIT_EMAIL   author e-mail of the runner's local baseline commits (server.mjs; default noreply@localhost)
#   FLY_ORG            the Fly org that owns rt-code-runner; when set, the deploy refuses to run signed in elsewhere
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
MAIN="$(dirname "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || echo "$ROOT/.git")")"
for env_file in "$ROOT/deploy/secrets/code-runner.env" "$MAIN/deploy/secrets/code-runner.env"; do
  if [ -f "$env_file" ]; then set -a; . "$env_file"; set +a; break; fi
done
if [ -n "${FLY_ORG:-}" ] && ! fly orgs show "$FLY_ORG" >/dev/null 2>&1; then
  echo "flyctl cannot see org $FLY_ORG (FLY_ORG): sign in to the account that owns it" >&2; exit 1
fi
ENV_ARGS=()
[ -n "${RUNNER_GIT_EMAIL:-}" ] && ENV_ARGS+=(--env "RUNNER_GIT_EMAIL=$RUNNER_GIT_EMAIL")
STAGE="$HERE/rt-deploy"
trap 'rm -rf "$STAGE"' EXIT
rm -rf "$STAGE"; mkdir -p "$STAGE"
for f in bluegreen-deploy.mjs bluegreenCore.mjs canary.mjs canaryCore.mjs hubUrl.mjs wranglerConfigCore.mjs; do cp "$ROOT/scripts/$f" "$STAGE/$f"; done
cd "$HERE" && fly deploy --remote-only --depot=false --ha=false ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} "$@"
