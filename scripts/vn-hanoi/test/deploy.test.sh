#!/usr/bin/env bash
# Offline tests for deploy.sh with a stateful aws stub. Run: bash scripts/vn-hanoi/test/deploy.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY="$HERE/../deploy.sh"
PASS=0; FAIL=0

new_state() { # $1 live blue weight, $2 healthy blue, $3 healthy green, $4 http code
  STUB_DIR="$(mktemp -d)"; export STUB_DIR
  echo "$1" >"$STUB_DIR/wblue"; echo "$2" >"$STUB_DIR/healthy_blue"; echo "$3" >"$STUB_DIR/healthy_green"; echo "$4" >"$STUB_DIR/http_code"
  mkdir -p "$STUB_DIR/bin"; cp "$HERE/curl-stub.sh" "$STUB_DIR/bin/curl"; chmod +x "$STUB_DIR/bin/curl"
  : >"$STUB_DIR/calls.log"; : >"$STUB_DIR/weights.log"
}
run() { PATH="$STUB_DIR/bin:$PATH" AWS_BIN="$HERE/aws-stub.sh" SLEEP_BIN=: bash "$DEPLOY" --image reg/app:1 --url https://x.test/health/ready --interval 1 --canary-seconds 2 --post-seconds 2 "$@" >"$STUB_DIR/out" 2>&1; echo $?; }
expect() { # name, want, got
  if [ "$2" = "$3" ]; then PASS=$((PASS + 1)); echo "ok   $1"; else FAIL=$((FAIL + 1)); echo "FAIL $1: want $2 got $3"; sed 's/^/     /' "$STUB_DIR/out" | tail -8; fi
}
calls() { grep -c "$1" "$STUB_DIR/calls.log" || true; }

# 1 dry-run touches nothing
new_state 100 1 0 200
rc=$(run); expect "dry-run exit" 0 "$rc"; expect "dry-run makes no aws call" 0 "$(wc -l <"$STUB_DIR/calls.log" | tr -d ' ')"
expect "dry-run prints the plan" yes "$(grep -q 'dry-run' "$STUB_DIR/out" && echo yes || echo no)"

# 2 happy path: blue live, green idle -> canary 90/10 then 0/100 and old (blue) scaled to 0
new_state 100 1 1 200
rc=$(run --apply); expect "apply happy exit" 0 "$rc"
expect "weights moved twice" 2 "$(wc -l <"$STUB_DIR/weights.log" | tr -d ' ')"
expect "final blue weight 0" 0 "$(cat "$STUB_DIR/wblue")"
expect "released event" 1 "$(grep -c vn_hanoi_deploy_done "$STUB_DIR/out")"

# 3 canary breach: probes fail -> rolled back to blue=100, exit 2
new_state 100 1 1 500
rc=$(run --apply); expect "canary breach exit" 2 "$rc"; expect "rolled back to blue 100" 100 "$(cat "$STUB_DIR/wblue")"

# 4 idle never healthy -> exit 1 before any weight change
new_state 100 1 0 200
rc=$(run --apply); expect "unhealthy idle exit" 1 "$rc"; expect "no weight change" 0 "$(wc -l <"$STUB_DIR/weights.log" | tr -d ' ')"

# 5 migration failure -> exit 1 before any weight change
new_state 100 1 1 200
rc=$(STUB_MIGRATE_EXIT=1 run --apply); expect "migration fail exit" 1 "$rc"; expect "no weight change on migration fail" 0 "$(wc -l <"$STUB_DIR/weights.log" | tr -d ' ')"

# 6 first release (live colour empty): no canary slice, single weight move
new_state 100 0 1 200
rc=$(run --apply); expect "first release exit" 0 "$rc"; expect "single weight move" 1 "$(wc -l <"$STUB_DIR/weights.log" | tr -d ' ')"

# 7 input validation
new_state 100 1 1 200
rc=$(run --image 'bad image;rm'); expect "bad image refused" 1 "$rc"
rc=$(run --canary-percent 90); expect "canary percent bound" 1 "$rc"
rc=$(VN_REGION=eu-west-1 run); expect "foreign region refused" 1 "$rc"

echo "passed=$PASS failed=$FAIL"
[ "$FAIL" = 0 ]
