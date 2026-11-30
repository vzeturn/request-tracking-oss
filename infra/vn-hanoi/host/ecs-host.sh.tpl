#!/bin/bash
# ECS container-instance bootstrap (terraform templatefile; $$ escapes a literal dollar). No secrets here.
set -euo pipefail
cat >/etc/ecs/ecs.config <<EOF
ECS_CLUSTER=${cluster}
ECS_ENABLE_TASK_IAM_ROLE=true
ECS_ENABLE_CONTAINER_METADATA=true
ECS_AVAILABLE_LOGGING_DRIVERS=["json-file","awslogs"]
EOF
# Container logs stay on the host (json-file, rotated); shipping them to CloudWatch would leave Vietnam.
mkdir -p /etc/docker
cat >/etc/docker/daemon.json <<'EOF'
{"log-driver":"json-file","log-opts":{"max-size":"20m","max-file":"5"}}
EOF
systemctl restart docker || true
