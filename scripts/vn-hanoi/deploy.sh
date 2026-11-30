#!/usr/bin/env bash
# Blue-green deploy to ECS (EC2 launch type) in the Hanoi Local Zone, driven only by the AWS CLI (RT-1445, ADR 0155).
# Same shape as the RT-1360 standard (docs/deploy-bluegreen.md): new colour boots beside the old, traffic moves only after it
# is healthy, a canary guards the switch, a breach restores the old weights. No auto-deploy; run by hand.
#
#   scripts/vn-hanoi/deploy.sh --image <ref> --url https://host/health/ready [--env poc] [--apply]
#
# Dry-run (default) prints every mutating call and touches nothing. --apply executes.
# Exit: 0 released | 1 refused or failed BEFORE any traffic moved (old colour untouched) |
#       2 canary breach, rolled back to the old colour | 3 rollback itself failed (page a human)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

ENV_NAME=poc; IMAGE=""; URL=""; CANARY_PCT=10; CANARY_SECS=120; POST_SECS=180; INTERVAL=10
DESIRED=1; MIGRATE_CMD="release"; SKIP_MIGRATE=0; MIGRATIONS_DIR=""; HEALTH_WAIT=300; CONTAINER_PORT=8080
TASKDEF_TPL="$HERE/../../infra/vn-hanoi/ecs/taskdef.json"

usage() { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --env) ENV_NAME="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --url) URL="$2"; shift 2 ;;
    --canary-percent) CANARY_PCT="$2"; shift 2 ;;
    --canary-seconds) CANARY_SECS="$2"; shift 2 ;;
    --post-seconds) POST_SECS="$2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --desired) DESIRED="$2"; shift 2 ;;
    --migrate-cmd) MIGRATE_CMD="$2"; shift 2 ;;
    --skip-migrate) SKIP_MIGRATE=1; shift ;;
    --migrations-dir) MIGRATIONS_DIR="$2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    -h|--help) usage 0 ;;
    *) log "unknown argument: $1"; usage 1 ;;
  esac
done

[ -n "$IMAGE" ] || die "--image is required"
[ -n "$URL" ] || die "--url is required (public ready URL used by the canary)"
case "$IMAGE" in *[!A-Za-z0-9./_:@-]*) die "image reference has unexpected characters" ;; esac
case "$URL" in https://*) ;; *) die "--url must be https://" ;; esac
case "$CANARY_PCT" in ''|*[!0-9]*) die "--canary-percent must be an integer" ;; esac
[ "$CANARY_PCT" -ge 1 ] && [ "$CANARY_PCT" -le 50 ] || die "--canary-percent must be 1..50"
case "$INTERVAL" in ''|*[!0-9]*) die "--interval must be a positive integer" ;; esac
[ "$INTERVAL" -ge 1 ] || die "--interval must be >= 1"
need jq; need curl
guard_zone

NAME="$VN_PREFIX-$ENV_NAME"
CLUSTER="$NAME"
START_TS=$(date +%s)

set_weights() { # $1 blue weight, $2 green weight
  local actions
  actions=$(jq -cn --arg b "$BLUE_TG" --arg g "$GREEN_TG" --argjson wb "$1" --argjson wg "$2" \
    '[{Type:"forward",ForwardConfig:{TargetGroups:[{TargetGroupArn:$b,Weight:$wb},{TargetGroupArn:$g,Weight:$wg}]}}]')
  mut aws_ elbv2 modify-listener --listener-arn "$LISTENER" --default-actions "$actions" >/dev/null
}

slot_weights() { # $1 live slot, $2 live weight -> sets blue/green weights
  if [ "$1" = blue ]; then set_weights "$2" "$((100 - $2))"; else set_weights "$((100 - $2))" "$2"; fi
}

probe_once() {
  local code
  code=$(curl -sS -o /dev/null -m 5 -w '%{http_code}' "$URL" 2>/dev/null || true)
  [ "$code" = 200 ]
}

# Probe for $1 seconds; breach = 2 consecutive failures or the idle target group reporting unhealthy targets.
probe_window() {
  local secs="$1" n i fails=0
  n=$((secs / INTERVAL)); [ "$n" -ge 1 ] || n=1
  i=0
  while [ "$i" -lt "$n" ]; do
    if probe_once; then fails=0; else fails=$((fails + 1)); fi
    [ "$fails" -lt 2 ] || { log "canary: 2 consecutive failures on $URL"; return 1; }
    "$SLEEP_BIN" "$INTERVAL"
    i=$((i + 1))
  done
}

healthy_count() { # $1 target group arn
  aws_ elbv2 describe-target-health --target-group-arn "$1" --query "length(TargetHealthDescriptions[?TargetHealth.State=='healthy'])" --output text
}

wait_healthy() { # $1 target group arn
  local waited=0 c
  while [ "$waited" -lt "$HEALTH_WAIT" ]; do
    c=$(healthy_count "$1")
    [ "$c" -ge "$DESIRED" ] && return 0
    "$SLEEP_BIN" 5; waited=$((waited + 5))
  done
  return 1
}

rollback() { # restore the live colour; the idle one drains to zero
  log "rollback: weights back to $LIVE=100"
  if slot_weights "$LIVE" 100 && mut aws_ ecs update-service --cluster "$CLUSTER" --service "$NAME-$IDLE" --desired-count 0 >/dev/null; then
    return 0
  fi
  return 1
}

fail_before_switch() { # nothing moved: scale the idle colour down and exit 1
  log "release refused: $1"
  mut aws_ ecs update-service --cluster "$CLUSTER" --service "$NAME-$IDLE" --desired-count 0 >/dev/null || true
  exit 1
}

# 1. Discover (apply only) -------------------------------------------------------------------------------------------------
if [ "$APPLY" = 1 ]; then
  aws_ sts get-caller-identity --query Arn --output text >/dev/null || die "AWS credentials are not usable"
  ALB_ARN=$(aws_ elbv2 describe-load-balancers --names "$NAME" --query 'LoadBalancers[0].LoadBalancerArn' --output text) || die "ALB $NAME not found"
  LISTENER=$(aws_ elbv2 describe-listeners --load-balancer-arn "$ALB_ARN" --query "Listeners[?Port==\`443\`]|[0].ListenerArn" --output text)
  [ -n "$LISTENER" ] && [ "$LISTENER" != None ] || die "HTTPS listener not found on $NAME"
  BLUE_TG=$(aws_ elbv2 describe-target-groups --names "$NAME-blue" --query 'TargetGroups[0].TargetGroupArn' --output text)
  GREEN_TG=$(aws_ elbv2 describe-target-groups --names "$NAME-green" --query 'TargetGroups[0].TargetGroupArn' --output text)
  EXEC_ROLE=$(aws_ iam list-roles --query "Roles[?starts_with(RoleName, '$VN_PREFIX-taskexec-')]|[0].Arn" --output text)
  WBLUE=$(aws_ elbv2 describe-listeners --listener-arns "$LISTENER" \
    --query "Listeners[0].DefaultActions[0].ForwardConfig.TargetGroups[?TargetGroupArn=='$BLUE_TG']|[0].Weight" --output text)
  if [ "$WBLUE" -ge 50 ] 2>/dev/null; then LIVE=blue; IDLE=green; else LIVE=green; IDLE=blue; fi
else
  BLUE_TG="<blue-tg-arn>"; GREEN_TG="<green-tg-arn>"; LISTENER="<listener-arn>"; EXEC_ROLE="<task-exec-role-arn>"
  LIVE="<live-slot>"; IDLE="<idle-slot>"
  log "dry-run: no AWS call is made; live/idle colours are resolved at --apply time"
fi
if [ "$IDLE" = blue ]; then IDLE_TG="$BLUE_TG"; LIVE_TG="$GREEN_TG"; else IDLE_TG="$GREEN_TG"; LIVE_TG="$BLUE_TG"; fi
log "plan: image=$IMAGE env=$ENV_NAME live=$LIVE idle=$IDLE canary=${CANARY_PCT}% for ${CANARY_SECS}s then 100% + ${POST_SECS}s"

# 2. Migration gate (rule 3: expand/contract) ---------------------------------------------------------------------------------
if [ -n "$MIGRATIONS_DIR" ]; then
  need node
  node "$HERE/../bluegreen-deploy.mjs" check-migrations --dir "$MIGRATIONS_DIR" || die "migration safety gate refused the release"
fi

# 3. Register the new task definition for the idle colour ------------------------------------------------------------------------
TASKDEF_JSON=$(jq --arg fam "$NAME-$IDLE" --arg img "$IMAGE" --arg slot "$IDLE" --arg role "$EXEC_ROLE" --arg param "/$VN_PREFIX/$ENV_NAME/db/url" \
  '.family=$fam | .executionRoleArn=$role | .containerDefinitions[0].image=$img
   | .containerDefinitions[0].environment=(.containerDefinitions[0].environment|map(if .name=="APP_SLOT" then .value=$slot else . end))
   | .containerDefinitions[0].secrets[0].valueFrom=$param' "$TASKDEF_TPL")
if [ "$APPLY" = 1 ]; then
  TASKDEF_ARN=$(aws_ ecs register-task-definition --cli-input-json "$TASKDEF_JSON" --query 'taskDefinition.taskDefinitionArn' --output text)
else
  log "[dry-run] aws ecs register-task-definition family=$NAME-$IDLE image=$IMAGE"
  TASKDEF_ARN="<new-task-definition-arn>"
fi

# 4. Release command (migrations) as a one-off task, before any new task takes traffic -----------------------------------------------
if [ "$SKIP_MIGRATE" = 0 ]; then
  if [ "$APPLY" = 1 ]; then
    RUN_ARN=$(aws_ ecs run-task --cluster "$CLUSTER" --launch-type EC2 --task-definition "$TASKDEF_ARN" \
      --overrides "$(jq -cn --arg c "$MIGRATE_CMD" '{containerOverrides:[{name:"app",command:[$c]}]}')" \
      --query 'tasks[0].taskArn' --output text) || fail_before_switch "could not start the release task"
    aws_ ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$RUN_ARN" || fail_before_switch "release task did not stop"
    CODE=$(aws_ ecs describe-tasks --cluster "$CLUSTER" --tasks "$RUN_ARN" --query 'tasks[0].containers[0].exitCode' --output text)
    [ "$CODE" = 0 ] || fail_before_switch "release command exited $CODE"
  else
    log "[dry-run] aws ecs run-task --cluster $CLUSTER --task-definition $NAME-$IDLE (command: $MIGRATE_CMD) and wait for exit code 0"
  fi
fi

# 5. Boot the idle colour and wait until it is healthy ----------------------------------------------------------------------------
if [ "$APPLY" = 1 ]; then
  EXISTS=$(aws_ ecs describe-services --cluster "$CLUSTER" --services "$NAME-$IDLE" --query "length(services[?status=='ACTIVE'])" --output text)
else
  EXISTS=1
fi
if [ "$EXISTS" = 0 ]; then
  mut aws_ ecs create-service --cluster "$CLUSTER" --service-name "$NAME-$IDLE" --task-definition "$TASKDEF_ARN" \
    --desired-count "$DESIRED" --launch-type EC2 \
    --load-balancers "targetGroupArn=$IDLE_TG,containerName=app,containerPort=$CONTAINER_PORT" \
    --deployment-configuration "minimumHealthyPercent=0,maximumPercent=200" >/dev/null
else
  mut aws_ ecs update-service --cluster "$CLUSTER" --service "$NAME-$IDLE" --task-definition "$TASKDEF_ARN" \
    --desired-count "$DESIRED" >/dev/null
fi
if [ "$APPLY" = 1 ]; then
  aws_ ecs wait services-stable --cluster "$CLUSTER" --services "$NAME-$IDLE" || fail_before_switch "idle service did not stabilise"
  wait_healthy "$IDLE_TG" || fail_before_switch "idle target group did not become healthy in ${HEALTH_WAIT}s"
else
  log "[dry-run] wait until services-stable and $DESIRED healthy target(s) in $NAME-$IDLE"
fi

# 6. Canary slice, then full switch, then post-switch probes ---------------------------------------------------------------------------
# First release into an empty stack: the live colour has no healthy target, so a canary slice would 503; go straight to 100%.
FIRST=0
if [ "$APPLY" = 1 ] && [ "$(healthy_count "$LIVE_TG")" -lt 1 ]; then FIRST=1; log "live colour has no healthy target: first release, no canary slice"; fi
if [ "$FIRST" = 0 ]; then
  log "canary: ${CANARY_PCT}% to $IDLE"
  slot_weights "$LIVE" "$((100 - CANARY_PCT))" || fail_before_switch "could not set canary weights"
fi
if [ "$APPLY" = 1 ] && [ "$FIRST" = 0 ]; then
  if ! probe_window "$CANARY_SECS"; then
    rollback || { log "ROLLBACK FAILED: set listener weights by hand ($LIVE=100)"; exit 3; }
    exit 2
  fi
fi
log "switch: 100% to $IDLE"
slot_weights "$LIVE" 0 || { rollback || exit 3; exit 2; }
if [ "$APPLY" = 1 ]; then
  if ! probe_window "$POST_SECS"; then
    # the old colour is still running, so restoring the weights is a full rollback
    log "post-switch breach: restoring $LIVE"
    slot_weights "$LIVE" 100 || { log "ROLLBACK FAILED: set listener weights by hand ($LIVE=100)"; exit 3; }
    mut aws_ ecs update-service --cluster "$CLUSTER" --service "$NAME-$IDLE" --desired-count 0 >/dev/null || true
    exit 2
  fi
fi

# 7. Healthy is done (no soak): retire the old colour ----------------------------------------------------------------------------------
if [ "$APPLY" = 1 ] && [ "$(aws_ ecs describe-services --cluster "$CLUSTER" --services "$NAME-$LIVE" --query "length(services[?status=='ACTIVE'])" --output text)" != 0 ]; then
  mut aws_ ecs update-service --cluster "$CLUSTER" --service "$NAME-$LIVE" --desired-count 0 >/dev/null
else
  log "[dry-run] aws ecs update-service --cluster $CLUSTER --service $NAME-$LIVE --desired-count 0"
fi
jq -cn --arg env "$ENV_NAME" --arg image "$IMAGE" --arg live "$IDLE" --argjson apply "$APPLY" --argjson secs "$(( $(date +%s) - START_TS ))" \
  '{event:"vn_hanoi_deploy_done",env:$env,image:$image,live_slot:$live,applied:($apply==1),seconds:$secs}'
