# AWS Hanoi Local Zone for Vietnam-resident data (RT-1445)

Status: design, 2026-11-28. Read-only research; no AWS resource was created. Sources are AWS pages fetched on 2026-11-28 (links in section 1).
Facts marked **[verify at PoC]** were not stated in the fetched text and must be checked with a read-only CLI call before any build.

## 0. Summary and decision

- Hanoi is Local Zone `ap-southeast-1-han-1a` (ID `aps1-han1-az1`), parent region Singapore (`ap-southeast-1`). It has EC2 (C7i/M7i/R7i), EBS (gp2/gp3/io1), ALB, ECS, EKS, VPC, Route 53 and S3 One Zone-IA. It has **no RDS, no Fargate, no NAT Gateway, no ElastiCache, no NLB**.
- EBS snapshots of Local Zone volumes can be stored in S3 **inside the Local Zone** (local snapshots), enforceable with IAM, so backups can stay in Vietnam.
- Design: one EC2 container instance (ECS, EC2 launch type) per environment running the app task and a self-managed Postgres on an encrypted gp3 volume, ALB in the zone, backups = local EBS snapshots (Data Lifecycle Manager) + pgBackRest WAL/base backups to S3 One Zone-IA in Hanoi.
- Cost: about **USD 135-160 per month** for the single-instance Check-In shape vs **about USD 21** on Fly today (app-arrival 10.89 + app-arrival-db 10.00). About 7x. Hanoi list prices were not published on the pages fetched, so the table is an estimate.
- PoC decision: **do not start a standing PoC.** Run a **48-hour throw-away PoC (about USD 8-12)** with synthetic data only, then tear it down. Because it is new cloud spend outside the Fly budget and the steady state is 7x Fly, main must confirm with the owner before creating the account resources (rule: new money -> ask). Standing production move waits for the owner's cost/legal decision (section 7).

## 1. What exists in han-1a (AWS documentation)

| Service | Hanoi | Source and note |
|---|---|---|
| Local Zone itself | Yes: `ap-southeast-1-han-1a`, parent Asia Pacific (Singapore), listed as a new Local Zone | aws.amazon.com/about-aws/global-infrastructure/localzones/locations/ |
| EC2 instance types | C7i, M7i, R7i | .../localzones/features/ |
| EBS volumes | gp2, gp3, io1; st1 and sc1 "upcoming" | features page |
| EBS snapshots | Yes. Stored in the parent region by default; **local snapshots in the zone** possible when the zone supports S3 (Hanoi lists S3 One Zone-IA) | docs.aws.amazon.com/ebs/latest/userguide/snapshots-localzones.html |
| Application Load Balancer | Yes (NLB not listed) | features page |
| ECS | Yes (EC2 launch type) | features page |
| EKS | Yes | features page |
| Fargate | Not listed -> treat as unavailable | features page |
| RDS | **Not available** -> Postgres is self-managed | features page |
| S3 | **One Zone-IA only** | features page |
| NAT Gateway | **Not available** -> use public IP on the instance or a NAT instance | features page |
| ElastiCache, FSx, DRS | Not available | features page |
| VPC, Direct Connect, Route 53, Shield Standard | Yes | features page |
| Opt-in | Required once: `aws ec2 modify-availability-zone-group --group-name ap-southeast-1-han-1 --opt-in-status opted-in --region ap-southeast-1` | local zones docs |

Control-plane limit (documented term "Parent Zone ID ... handles some of the Local Zone control plane operations, such as API calls"): API calls, IAM, SSM, ECR, CloudWatch and Secrets endpoints live in Singapore. These carry metadata, commands and logs, **not** the database or request payloads. Rules that follow: no personal data in task environment variables, command output, CloudWatch logs or ECR images; logs that can contain personal data are written to local files or shipped to a store in the zone.

Open items **[verify at PoC]**: ALB with a subnet only in the Local Zone (single-AZ ALB); that ECS agent and SSM agent register from the zone; whether ECR pull and SSM work through Singapore endpoints without a NAT (public IP needed); Hanoi price list (`aws pricing get-products` is read-only); EC2 quota for C7i/M7i in the zone (new account default may be 0, a quota request is needed).

## 2. Architecture

```
Internet (VN users, hotel agents)
   -> Route 53 / Cloudflare DNS (DNS only, proxy OFF: no TLS termination outside VN)
   -> ALB (han-1a subnet, TLS with ACM-imported or Lets Encrypt cert)   [ACM issuance is Singapore control plane; cert holds no user data]
   -> ECS cluster "checkin-han" (EC2 launch type, 1 container instance m7i.large, ASG min=max=1, Hanoi subnet)
        - task app (blue) / task app (green)  -- bridge or awsvpc, dynamic ports behind ALB target groups
        - task postgres (or Postgres on host) -> EBS gp3 data volume, encrypted (KMS key in Singapore control plane; key material never leaves AWS)
        - sidecar pgBackRest -> S3 One Zone-IA bucket in han-1a (WAL archive + daily full/incremental)
   -> Data Lifecycle Manager: hourly EBS snapshots stored in han-1a S3, retention 7 daily + 4 weekly
```

Network: VPC in Singapore with one public subnet in han-1a (an LZ subnet is created with `--availability-zone ap-southeast-1-han-1a`). Security groups: ALB 443 from anywhere; instance only from the ALB SG; Postgres port never exposed (same host, or SG to app tasks); SSH closed, access through SSM Session Manager only. IMDSv2 required.

Compute: `m7i.large` (2 vCPU, 8 GB) for app plus Postgres at Check-In scale (Fly: 1 GB app + 1 GB DB, peak 0.9 GB and 0.4 GB, CPU under 15 percent). `c7i.large` (4 GB) is the cheaper option if RAM allows; start with m7i, right-size after a week.

No HA in Phase 1: a single LZ has a single AZ; instance loss = restore volume from snapshot or replay WAL into a new instance (RTO about 30-60 min, RPO about 1 min with WAL archiving). A second instance in the same zone adds only instance-level redundancy and doubles cost; decide after PoC. Cross-zone DR to Singapore is **not allowed** by the residency goal.

### Backup, entirely in Vietnam
1. EBS snapshots: DLM policy with local snapshot target (`Location: LOCAL_ZONE`/`OUTPOST_LOCAL`-style target in the policy, exact key **[verify at PoC]**); an IAM SCP/policy denies `ec2:CreateSnapshot`, `ec2:CopySnapshot` and `ec2:CreateSnapshots` unless the snapshot location is the Local Zone (as in the EBS guide section "Controlling access with IAM").
2. pgBackRest: repo on S3 One Zone-IA in the zone, SSE-KMS, lifecycle expiry 35 days; bucket policy denies requests not from the zone endpoint and denies replication.
3. Weekly restore drill into a scratch instance in the zone (same as the Fly drill in docs/fly-cost-optimization.md), result logged on the hub.
4. No backup copies to R2, Fly or Singapore for this data set.

## 3. Deploy design: canary and rollback (blue-green, matches RT-1360 / ADR 0153)

Design only; no script is committed in this request. A new `scripts/aws-han-deploy.mjs` would be tested like `bluegreenCore.mjs` (pure logic + CLI wrapper). All steps are idempotent: re-running with the same image digest changes nothing.

Prereqs per rule of docs/deploy-bluegreen.md: ready check `/health/ready`, expand/contract migrations (same `check-migrations` gate), PG advisory locks for jobs, shared sessions in Postgres.

Image path: build on iMac or the Docker host, push to ECR (Singapore; image has no data), tag `<git sha>`; the task pins the **digest**.

```
deploy(app, sha, readyUrl):
 1  gate: tests + check-migrations (unchanged repo gate)
 2  aws ecr describe-images -> digest for sha          (fail if missing)
 3  release step: run migrations as a one-off task:
      aws ecs run-task --task-definition <app>-migrate:<new> ... ; wait exit 0   (expand-only, old colour keeps serving)
 4  aws ecs register-task-definition (digest, env from SSM parameter refs)       -> td:N+1
 5  create/refresh target group tg-green; aws ecs update-service --service <app>-green --task-definition td:N+1 --desired-count 1
 6  wait: aws ecs wait services-stable ; target health = healthy on /health/ready (ALB health check)
 7  canary: aws elbv2 modify-listener rule with weighted forward  blue 90 / green 10
      run scripts/canary.mjs against the green path for CANARY_MIN minutes (same breach rules as ADR 0142: 5xx rate, latency, ready path)
 8  healthy -> weights green 100 / blue 0 (no soak, per "release without soak"); keep blue task definition N recorded
 9  scale blue service to 0 after drain (deregistration delay 30 s = kill_timeout)
 10 print one JSON line "aws_bluegreen_done": {sha, td, downtime.failed, canary}
rollback (automatic on any failure in 5-7, or manual `rollback`):
 R1 listener weights -> blue 100 / green 0   (single API call, seconds)
 R2 aws ecs update-service --service <app>-green --desired-count 0
 R3 file incident on the hub, record the failed digest; DB stays on expand-only schema so blue still works
 R4 exit code 2 (same as the Fly script)
```

SSM usage: host-level work (pgBackRest stanza check, snapshot trigger, volume resize, log rotation) via `aws ssm send-command --document-name AWS-RunShellScript` with output sent to a **local file on the host**, not CloudWatch/S3 in Singapore; commands are named SSM documents kept in the repo so the run is repeatable. Infra (VPC, subnet, SG, ALB, ASG, bucket, DLM) in Terraform with state in an S3 One Zone-IA bucket in the zone (state has no personal data; if the backend cannot be in the zone, use a Singapore bucket) **[verify at PoC]**. A fallback is a bootstrap shell script with `aws ... describe || create` guards.

Capacity during the swap: blue plus green plus Postgres on one m7i.large (about 1 GB + 1 GB + 1 GB used) fits; the Postgres task is not part of the swap.

No GitHub Actions and no auto-deploy: the script runs by hand through the repo gate (global rule).

## 4. Cost: Hanoi estimate vs Fly (USD per month, 730 h)

Hanoi list prices were not on the fetched AWS pages (the pricing page only says Local Zone prices differ from the parent region and are listed per service). Figures below take Singapore on-demand prices plus a 10-20 percent Local Zone premium; they are estimates until `aws pricing get-products` is read at PoC.

| Line | Hanoi single-instance (Check-In shape) | Notes |
|---|---|---|
| EC2 m7i.large on-demand | 100-115 | c7i.large (4 GB) about 70-80; 1-year savings plan about -30 percent |
| EBS gp3 40 GB + 3000 IOPS baseline | 4-5 | |
| EBS snapshots (local, incremental, about 5 GB) | 1 | stored in zone S3 |
| ALB (hour + a few LCUs) | 20-25 | the biggest avoidable line; a Caddy/Nginx on the instance with an Elastic IP removes it at the cost of the ALB canary weighting |
| S3 One Zone-IA backups (about 10 GB) | 1 | |
| Public IPv4 (2) + data transfer out (about 50 GB) | 8-12 | internet egress is billed |
| Route 53 zone | 0.5 | |
| **Total** | **about 135-160** | |
| Same without ALB (instance proxy, c7i.large) | about 90-100 | |
| **Fly today for the same service (app-arrival 10.89 + app-arrival-db 10.00)** | **about 21** | docs/fly-cost-optimization.md, 2026-11-28 |

Reading: Local Zone Hanoi is about 4-7x Fly for one small service because the fixed cost of an instance, ALB and addresses does not shrink. It becomes reasonable only when several products share one instance or one Postgres (the saas-architecture rule: one app, tenant by host); then per-service marginal cost falls toward the instance share. Whole-fleet Fly is about USD 252 per month, so moving everything is out of scope.

## 5. Fallback: VNG Cloud (GreenNode)

Not verified in depth; the docs host redirected to docs.greennode.ai (VNG Cloud now trades as GreenNode) and the redirect was not followed in this read-only pass. From the request text: Terraform provider, vDB (managed database), VKS (managed Kubernetes). Compare at PoC time:

| Criterion | AWS Hanoi LZ | VNG Cloud |
|---|---|---|
| Data and control plane in VN | Data yes; API/control plane Singapore | Operator and region in VN (confirm control plane location) |
| Managed Postgres | No (self-managed) | vDB (confirm Postgres version, backup location, PITR) |
| Orchestration | ECS/EKS | VKS |
| IaC | Terraform AWS provider, AWS CLI/SSM | Terraform provider (confirm resource coverage) |
| Tooling maturity for our scripts | high | to be checked |
| Cost | table above | quote needed; local VND billing |

Recommendation: keep AWS Hanoi as the primary design because the owner chose it and the scripts are portable; request a VNG Cloud quote and a read-only docs pass before the owner decision, because a managed vDB removes the backup/HA work in section 2.

## 6. Legal note (residency)

Treat as a working reading, to be re-checked with `get_standards` before any customer-facing claim: the Vietnamese rules (Data Law 2024, Personal Data Protection Law effective 1 Jan 2026 and its decrees, Decree 53/2022 on localisation for the cases it names) treat **processing** abroad, not only storage, as a cross-border transfer needing an impact assessment filed with the authority. Therefore application and database must both sit in Vietnam, which the Hanoi Local Zone delivers for the data plane. Residual risks to state to the owner: (1) the AWS control plane and IAM in Singapore (metadata only; mitigated by keeping personal data out of API payloads, logs, tags, task definitions); (2) AWS is a foreign provider with ops staff abroad able to reach the account; legal view needed on whether this counts as a transfer; (3) DNS or CDN in front (Cloudflare proxy) terminates TLS outside Vietnam, so Check-In traffic must not go through the proxy for the resident data set. None of this is legal advice; owner decision.

## 7. PoC decision (criterion 5)

| Option | Cost | Verdict |
|---|---|---|
| A. Standing PoC (m7i.large + ALB, left running) | about 135-160 per month | **No**: about 7x Fly, not "small" |
| B. 48-hour throw-away PoC, synthetic data, one c7i.large or m7i.large, ALB for 2 hours, teardown script, spend alarm | about USD 8-12 total | **Recommended** after owner confirms the AWS account/spend |
| C. Skip PoC, get VNG quote only | 0 | Fallback if B is declined |

PoC checklist for B (each answers an open item in section 1): opt in the zone group; confirm quotas; launch ECS instance; register ECS and SSM; run an app task behind ALB; run pgBackRest to the zone bucket; create a local EBS snapshot and attempt a copy to Singapore (must be denied); run the deploy script with a bad image (rollback) and a good image (canary pass); read Hanoi prices; destroy everything; write the measured numbers into this file.

Guardrails for PoC: Tag everything `rt=1445`; an AWS Budget of USD 15 with alert; a teardown command listed before the first create; no real customer data (synthetic only); no secret in the repo.

Main must ask the owner (AskUserQuestion or set_waiting owner with these options): "Run option B (about USD 8-12)?", "Skip to VNG quote", "Stop here".

## 8. Acceptance map

1. Services at han-1a with sources: section 1.
2. Architecture and backup inside Vietnam: section 2 (and legal: section 6).
3. Idempotent deploy with canary and rollback (design): section 3. The runnable script is a follow-up slice after the PoC answers the open items.
4. Cost table vs Fly: section 4.
5. PoC decision with cost: section 7.
