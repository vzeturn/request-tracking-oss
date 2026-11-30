#!/usr/bin/env bash
# Stateful aws stub for deploy.test.sh. State lives in $STUB_DIR. Logs every call (no secrets involved).
set -euo pipefail
shift 2 # --region <r>
echo "$*" >>"$STUB_DIR/calls.log"
case "$1 $2" in
  "sts get-caller-identity") echo "arn:aws:iam::000000000000:user/test" ;;
  "elbv2 describe-load-balancers") echo "arn:alb" ;;
  "elbv2 describe-listeners")
    if [[ "$*" == *"--listener-arns"* ]]; then cat "$STUB_DIR/wblue"; else echo "arn:listener"; fi ;;
  "elbv2 describe-target-groups")
    if [[ "$*" == *"-blue"* ]]; then echo "arn:tg-blue"; else echo "arn:tg-green"; fi ;;
  "elbv2 modify-listener")
    # record the blue weight from the JSON actions
    echo "$*" | sed -E 's/.*tg-blue","Weight":([0-9]+).*/\1/' >"$STUB_DIR/wblue"
    echo "$*" >>"$STUB_DIR/weights.log" ;;
  "elbv2 describe-target-health")
    if [[ "$*" == *"tg-blue"* ]]; then cat "$STUB_DIR/healthy_blue"; else cat "$STUB_DIR/healthy_green"; fi ;;
  "iam list-roles") echo "arn:role/rt-vn-taskexec-x" ;;
  "ecs register-task-definition") echo "arn:taskdef:1" ;;
  "ecs run-task") echo "arn:task:1" ;;
  "ecs wait") : ;;
  "ecs describe-tasks") echo "${STUB_MIGRATE_EXIT:-0}" ;;
  "ecs describe-services") echo "1" ;;
  "ecs update-service"|"ecs create-service") : ;;
  *) echo "unexpected aws call: $*" >&2; exit 9 ;;
esac
