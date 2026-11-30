# Vietnam data residency on AWS Hanoi Local Zone (RT-1445)

Status: research and design, 2026-11-28. Nothing in this document has been provisioned and nothing has been spent: every script is
dry-run or read-only, and `terraform plan` was the only live call (31 resources to add, none created). Decision record:
[ADR 0155](adr/0155-vn-data-residency-aws-hanoi-local-zone.md).

Audience: the owner (cost and PoC decision) and whoever runs the PoC. This is engineering input, not legal advice.

## 1. Summary

- AWS opened the Hanoi Local Zone `ap-southeast-1-han-1a` (zone id `apse1-han1-az1`, parent region ap-southeast-1 Singapore). It runs
  **EC2 (C7i/M7i/R7i), EBS (gp2/gp3/io1), ECS and EKS, ALB, S3 One Zone-IA (directory buckets) and local EBS snapshots**, so an app and a
  self-run Postgres can both run, and be backed up, inside Vietnam.
- It does **not** run RDS, Fargate, NAT Gateway, NLB, ElastiCache, FSx or interface VPC endpoints, and it is a **single zone**: no multi-AZ.
  The database is therefore a self-run Postgres on EC2 plus EBS, and a real second copy has to live at another Vietnamese provider.
- The **control plane stays in Singapore**: API calls, metadata, IAM, bucket names, KMS keys and ECR images are in ap-southeast-1. Only the
  workload data (instance memory, EBS, local snapshots, directory-bucket objects) is in Hanoi. The design keeps personal data out of
  everything the control plane sees (section 4).
- Cost is the real price of residency: about **6x to 40x** the current Fly cost of app-arrival (section 8). A 7-day Check-In PoC costs about
  **USD 25 to 65** (section 10). It is new cloud spend, so it waits for the owner.
- Fallback: **VNG Cloud (GreenNode)** has Hanoi with two zones (real HA), managed vDB PostgreSQL, a Terraform provider and Vietnamese
  invoicing. It costs less than the AWS Hanoi HA tier and has a smaller feature set (section 9).

## 2. Why: the legal driver

Premise from the request: running the **app** outside Vietnam while the **database** is in Vietnam can still count as a cross-border
transfer, because the app reads and processes the personal data abroad. So the app and the database both have to run in Vietnam, and so do
the backups and any log that carries personal data.

Texts in force (taken from the RT standards catalogue, not Decree 13/2023, which is superseded):

| Text | Why it matters here |
|---|---|
| Personal Data Protection Law 91/2025/QH15, effective 2026-01-01 | cross-border transfer rules; processing abroad counts |
| Decree 356/2025, Art. 18 | cross-border transfer impact assessment dossier |
| Decree 330/2026 | administrative fines, up to 5% of revenue |
| Data Law 60/2024 and Cybersecurity Law 116/2025 | data-in-Vietnam obligations for some data classes |

What this design does about it: app, Postgres, snapshots, dumps and container logs all stay on Hanoi hardware; the second backup copy is at a
Vietnamese provider; the residency-guard IAM policy refuses a regional snapshot or a snapshot copy. What it cannot remove is the Singapore
control plane, which is why section 4 limits what may pass through it. Whether control-plane metadata needs a transfer dossier is a question
for counsel; the design makes the answer "no personal data in metadata" so the answer is easy.

## 3. Services in ap-southeast-1-han-1a (AWS sources)

Checked against AWS pages on 2026-11-28. The zone shows `not-opted-in` for our account (`aws ec2 describe-availability-zones`,
read-only); opting in is free and is a plan item, not done.

| Need | In han-1a? | Note | Source |
|---|---|---|---|
| Zone, parent region, GA | yes | zone id apse1-han1-az1, border group ap-southeast-1-han-1, parent zone ap-southeast-1c | [Local Zones list](https://docs.aws.amazon.com/local-zones/latest/ug/available-local-zones.html) |
| EC2 instance families | C7i, M7i, R7i only | smallest useful size is `large` (2 vCPU) | [Local Zones features](https://aws.amazon.com/about-aws/global-infrastructure/localzones/features/) |
| EBS | gp2, gp3, io1 | st1/sc1 listed as upcoming; always encrypted | [EBS encryption in Local Zones](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-encryption-local-zones-outposts-wavelength.html) |
| EBS snapshots kept local | yes | `create-snapshot --location local`, same-zone restore only | [Local snapshots](https://docs.aws.amazon.com/ebs/latest/userguide/snapshots-localzones.html) |
| ECS, EC2 launch type | yes | Fargate is not supported in Local Zones | [ECS regions and zones](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/cluster-regions-zones.html) |
| EKS | yes | not used (ECS is simpler for one app) | Local Zones features |
| Application Load Balancer | yes | no NLB; no WAF, mTLS or Lambda targets on Local Zone subnets; all enabled zones of one ALB must be the same type | [ALB subnets](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/application-load-balancers.html) |
| S3 | One Zone-IA via **directory buckets** | name `<base>--apse1-han1-az1--x-s3`; Block Public Access always on; `s3 sync` unsupported | [S3 in Local Zones](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-lz.html) |
| VPC, Direct Connect, Route 53 geoproximity, Shield Standard | yes | | Local Zones features |
| Systems Manager (SSM) | **unconfirmed** | the SSM VPC-endpoint guide does not list Local Zone support; instances reach the public SSM endpoints over the internet. PoC item 2 | [SSM endpoints](https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-create-vpc.html) |
| RDS | **no** | self-run Postgres instead | Local Zones features |
| Fargate | **no** | ECS on EC2 | ECS regions and zones |
| NAT Gateway | **no** | hosts get public IPv4 with a closed security group, or a NAT instance | Local Zones features |
| ElastiCache, FSx, AWS DRS | **no** | not needed | Local Zones features |
| VPC interface endpoints in Local Zone subnets | **no** | SSM, ECS, ECR, KMS calls use the internet to Singapore. A S3 gateway endpoint is shown in the S3 Local Zones blog and not in the VPC guide: PoC item 3 | [VPC endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html) |
| Multi-AZ | **no** | Hanoi has one AWS zone | Local Zones list |

Pricing (price list dated 2026-11-24, USD, Hanoi): m7i.large 0.1260/h, c7i.large 0.1029/h, r7i.large 0.1596/h, m7i.xlarge 0.2520/h; gp3
0.1344 per GB-month; local snapshot 0.07 per GB-month (the price list labels it "Istanbul" by mistake; the usage type is HAN1); ALB 0.0775/h
plus 0.0125 per LCU-hour; S3 One Zone-IA 0.0154 per GB-month; public IPv4 0.005/h; transfer out 100 GB free then 0.12 per GB; transfer to the
parent region 0.20 per GB.

## 4. The Singapore control-plane caveat

Every AWS API call for a Local Zone resource goes to ap-southeast-1 over the internet. The following therefore live in Singapore, not Hanoi:

| In Singapore (control plane) | In Hanoi (data plane) |
|---|---|
| EC2/ECS/ELB resource metadata, task definitions, task environment | instance memory and CPU work, request processing |
| IAM roles and policies, bucket names, lifecycle rules | EBS volume contents, local snapshots |
| KMS key material for EBS encryption | directory-bucket objects (dumps, WAL) |
| ECR image layers, SSM Parameter Store values | container logs (kept on the host, see below) |
| CloudWatch logs and metrics if enabled | Postgres data |

Rules that follow, enforced by the Terraform and scripts:

1. **No personal data in names, tags, task environment variables, SSM parameters, command text or log shipping.** Resource names are
   `rt-vn-<env>-...`; the database URL is the only secret and it is a credential, not personal data.
2. **No CloudWatch**: container logs use the `json-file` driver with rotation on the host; read them over SSM Session Manager.
3. **Snapshots are local only**: the residency-guard IAM policy denies `CreateSnapshot(s)` without `ec2:Location=local`, and denies
   `CopySnapshot` and `ModifySnapshotAttribute` outright.
4. **Terraform state is local** (an S3 backend would sit in Singapore).
5. **TLS terminates in Hanoi** (ALB or the host proxy). A Cloudflare orange-cloud proxy terminates TLS and sees the plaintext at an edge that
   may not be in Vietnam, so the public hostname is **DNS-only** (grey cloud) for residency-bound tenants. Cloudflare R2 must not hold
   personal data for these tenants either; its role moves to the directory bucket and the Vietnamese offsite copy.
6. If the owner later wants the metadata question closed completely, the answer is VNG Cloud (section 9), whose control plane is in Vietnam.

## 5. Architecture

```
            DNS-only hostname (Route 53 or the registrar; no proxy)
                         |
                  ALB (HTTPS, Hanoi)  --- weights blue/green ---+
                         |                                      |
        +----------------+-----------------+                    |
        |   ECS container instance (m7i.large, public IPv4,     |
        |   closed SG, SSM role)                                |
        |   +-- service rt-vn-<env>-blue   (task, dynamic port) <+
        |   +-- service rt-vn-<env>-green  (task, dynamic port) <+
        +----------------+-----------------+
                         | 5432 (SG-to-SG)
        +----------------+-----------------+        local EBS snapshots (same zone)
        |   Postgres 16 primary (m7i.large)  |------> directory bucket: WAL + age-encrypted dumps (Hanoi)
        |   gp3 data volume, XFS, checksums  |------> nightly offsite copy -> second Vietnam provider (S3-compatible)
        +------------------------------------+
        optional: streaming replica on a second host (same zone: protects the instance, not the zone)
```

- **Compute**: ECS cluster with EC2 capacity (one-instance Auto Scaling group so a dead host is replaced). Blue and green are two ECS services
  with one task each on dynamic ports (bridge networking, ALB target type `instance`); the Fargate option does not exist here.
- **Database**: Postgres 16 on a dedicated EC2 host (`infra/vn-hanoi/host/db-host.sh`), data on a gp3 volume with `prevent_destroy`, data
  checksums on, SCRAM auth, reachable only from the app security group. The password is created on the host and stored as an SSM SecureString;
  it is never a Terraform value and never printed.
- **No Fly-style scale-to-zero, no managed failover.** Recovery from host loss is: new instance, attach the same EBS volume (about minutes);
  recovery from volume loss is: restore the newest local snapshot plus WAL replay (RPO about 5 minutes with `archive_timeout=300`).

### Backup design, everything inside Vietnam

| Layer | What | Where | RPO | Notes |
|---|---|---|---|---|
| 1 | EBS local snapshot of the data volume, daily, keep 14 | Hanoi (local snapshot) | 24 h | `backup.sh snapshot`; restore only into han-1a; lineage must stay local |
| 2 | WAL archive plus age-encrypted logical dump | Hanoi directory bucket (One Zone-IA) | about 5 min (WAL), 24 h (dump) | `archive_command` and `backup.sh dump`; same zone as the primary |
| 3 | Offsite copy of the newest dump | a second Vietnamese provider (VNG vStorage S3-compatible, or an on-prem NAS) | 24 h | `backup.sh offsite`; this is the only copy that survives loss of the whole Hanoi zone |

Layers 1 and 2 share one zone, so they protect against instance, volume and operator error, **not** against loss of the zone. Layer 3 is
what makes the backup survive a zone loss while staying in Vietnam. Encryption: `age` with a public recipient key held in the repo-owner's
vault; the private key is kept offline in a different place from the backups. Not available in Local Zones and therefore not used: fast
snapshot restore, EBS direct APIs, Recycle Bin, snapshot archive, cross-region copy. A restore drill (new volume from the snapshot, mount, start
Postgres, row counts) is part of the PoC and repeats monthly.

## 6. Deploy: blue-green with the AWS CLI only

`scripts/vn-hanoi/deploy.sh` mirrors the RT-1360 standard ([deploy-bluegreen.md](deploy-bluegreen.md), [ADR 0153](adr/0153-bluegreen-deploy-standard.md))
on ECS and an ALB. No GitHub Actions, no auto-deploy: it is run by hand through the repo gate.

```
scripts/vn-hanoi/deploy.sh --image <registry/app:tag> --url https://<host>/health/ready [--env poc] [--migrations-dir <dir>] [--apply]
```

Default is dry-run: every mutating call is printed with `[dry-run]` and no AWS call is made, so it works offline. `--apply` executes.

| Step | What happens | Maps to RT-1360 rule |
|---|---|---|
| 1 | discover ALB listener, blue/green target groups, which colour holds the weight | |
| 2 | optional `--migrations-dir`: run `scripts/bluegreen-deploy.mjs check-migrations` (expand/contract gate) | 3 |
| 3 | register a task definition for the **idle** colour with the new image | |
| 4 | run the release command (`release`) as a one-off task; non-zero exit stops the release before any traffic moves | 1 (release_command) |
| 5 | start the idle service, wait for `services-stable` and healthy targets (`/health/ready`) | 1 |
| 6 | canary: 10% of traffic to the new colour, probe the public ready URL; 2 consecutive failures = breach | 6 |
| 7 | 100% to the new colour, probe again; healthy means done, **no soak** | 6 |
| 8 | scale the old colour to zero; print a `vn_hanoi_deploy_done` JSON line for the RT request | |

`deploy.sh` targets the ALB variants (P + ALB and H). Tier S and plain P use a host proxy (Caddy) instead of the ALB; that swap is not written
and is the first thing to build if the owner prefers the cheaper tiers.

Rollback is a weight reset: the old colour keeps running until step 8, so a breach at step 6 or 7 sets the listener back to 100% on the old
colour and scales the new one to zero. The first release into an empty stack has no healthy live colour, so it skips the canary slice.

Exit codes: **0** released; **1** refused or failed before any traffic moved (old colour untouched); **2** canary breach, rolled back;
**3** rollback itself failed, a human must set the listener weights (the message names the colour). Rules 4 and 5 are the app's side: advisory
locks for schedulers and sessions in Postgres, not on the host. Capacity: during the swap the host runs two tasks; an m7i.large (8 GiB) is
enough for a 768 MiB task pair.

`scripts/vn-hanoi/test/deploy.test.sh` runs 18 offline checks against a stateful `aws` stub: dry-run touches nothing, happy path, canary
breach with rollback, never-healthy idle colour, failed release command, first release, and input validation (image reference, canary
percent, a non-Singapore region).

## 7. What is in the repository

| Path | Purpose |
|---|---|
| `infra/vn-hanoi/terraform/` | VPC, subnets, security groups, ALB with blue/green target groups, ECS cluster, host launch template and ASG, Postgres host, EBS data volume, directory bucket, IAM (SSM, ECS, residency guard, task execution). `terraform validate` passes; `plan` shows 31 to add |
| `infra/vn-hanoi/host/` | `ecs-host.sh.tpl` (ECS agent, json-file logging) and `db-host.sh` (Postgres 16 bootstrap) |
| `infra/vn-hanoi/ecs/taskdef.json` | task definition template (bridge, dynamic port, secret from SSM) |
| `scripts/vn-hanoi/plan.sh` | read-only preflight: `terraform fmt`, `validate`; `--live` adds zone status, instance offerings and `terraform plan`. There is no apply in it |
| `scripts/vn-hanoi/deploy.sh` | blue-green deploy (above) |
| `scripts/vn-hanoi/backup.sh` | `snapshot`, `prune`, `dump`, `offsite`; dry-run by default |
| `scripts/vn-hanoi/lib.sh` | pins every call to ap-southeast-1 / han-1a, redacts account ids and keys, dry-run wrapper |

```
scripts/vn-hanoi/plan.sh              # offline: fmt + validate
scripts/vn-hanoi/plan.sh --live       # read-only AWS checks + terraform plan
scripts/vn-hanoi/deploy.sh --image x --url https://x/health/ready          # dry-run
bash scripts/vn-hanoi/test/deploy.test.sh                                  # offline tests
```

## 8. Monthly cost versus Fly

730 hours per month, Hanoi list prices from section 3, USD. Egress assumed under the 100 GB free tier. Dollar figures for Fly are an estimate:
there is no Fly token in this environment to read the real bill.

| Option | Composition | USD / month |
|---|---|---|
| **Fly today (app-arrival)** | app shared-cpu-2x 1 GB in sin about 7 to 9; Postgres shared-cpu-1x 512 MB 3.69 + 10 GB volume 1.50; dedicated IPv4 2; R2 cents | **about 13 to 18** |
| AWS Hanoi **S** (PoC) | 1 m7i.large for app + Postgres (92.0), 80 GB gp3 (10.8), snapshots (3.5), 1 IPv4 (3.7), directory bucket 50 GB (0.8), host proxy instead of ALB | **about 111** |
| AWS Hanoi **P** (as designed) | 2 m7i.large (184.0), 110 GB gp3 (14.8), snapshots (3.5), 2 IPv4 (7.3), bucket (0.8), no ALB | **about 210** |
| AWS Hanoi **P + ALB** | P plus ALB 56.6 + 1 LCU 9.1 + ALB IPv4 3.7 | **about 280** |
| AWS Hanoi **H** (production grade) | 2 app m7i.large (184.0), Postgres primary + replica r7i.large (233.0), 320 GB gp3 (43.0), snapshots (14), ALB (65.7), 5 IPv4 (18.3), bucket 100 GB (1.5) | **about 560** |
| VNG Cloud **S** | app VM 2x4 AMD 476,784 VND + vDB PostgreSQL 2 nodes 2x4 at 840,000 VND each + 50 GB object storage 50,000 VND = 2,206,784 VND | **about 87** at 25,500 VND per USD (assumed rate); load balancer, volumes and egress not priced |
| VNG Cloud, self-run Postgres | app VM 2x4 476,784 + DB VM 4x8 AMD 953,568 = 1,430,352 VND | **about 56**, same exclusions |

Reading it: AWS Hanoi is about **6 to 9 times** Fly at the smallest honest setup, **12 to 22 times** with two hosts and an ALB, and **30 to
40 times** at production grade. The ALB is the largest single add-on; it buys weighted blue-green and header pinning, and the Caddy-on-host
alternative saves about 66 USD per month at the cost of a brief blip at the switch. The residency premium is mostly the fixed price of two
`large` hosts (no smaller size, no scale-to-zero, no shared CPU), not the data.

## 9. Fallback: VNG Cloud (GreenNode)

Use it when AWS Hanoi is too expensive, when the Singapore control plane turns out to matter to counsel, or when real HA inside Vietnam is
required (the AWS zone is single).

- Regions HAN-01 (zones HAN01-1A and HAN01-1B) and HCM; **two zones in Hanoi means real HA in Vietnam**.
- Terraform provider `vngcloud/vngcloud` (vServer, VKS Kubernetes, vLB, vDB), authenticated with a client id and secret against the IAM token
  endpoint; the provider example keeps state in vStorage (S3-compatible), which keeps state in Vietnam too.
- **vDB PostgreSQL** managed clusters of 2 to 10 nodes (replaces the self-run Postgres and its backup work); VKS has a free control plane;
  vStorage is S3-compatible and doubles as the **layer 3 offsite copy** in the AWS design.
- Prices in section 8 are from the public price list; load balancer, block volume and egress prices were not captured. Support language and
  SLA terms were not reviewed.

```hcl
terraform {
  required_providers {
    vngcloud = { source = "vngcloud/vngcloud", version = "~> 1.3" }
  }
}
provider "vngcloud" {
  token_url     = "https://iamapis.vngcloud.vn/accounts-api/v2/auth/token"
  client_id     = var.client_id       # service-account values come from the vault, never from git
  client_secret = var.client_secret
}
```

The deploy scripts here are AWS-specific; a VNG port would replace `aws ecs`/`elbv2` with the vLB API or Kubernetes rollouts. That port is
not written; estimate one slice.

## 10. PoC decision: Check-In Online

Recommendation: **run a 7-day Check-In PoC on AWS Hanoi tier S, then P if S passes**, because Check-In (app-arrival) is the product that holds
guest identity data and already flags the Singapore data-region risk in its architecture notes. It is **not started**: this is new cloud spend
and a legal-posture decision, which belong to the owner.

| Item | Value |
|---|---|
| PoC cost | tier S about 26 USD for 7 days; tier P without ALB about 50; P + ALB about 65. Opt-in, the VPC and the zone group are free |
| Cap | stop at 100 USD; `terraform destroy` (the data volume has `prevent_destroy`, so remove it explicitly) |
| Credits | the dev/test AWS credit policy applies if the credits cover Local Zone usage; not verified |
| Data | **synthetic only**: the PoC never receives real guest data |
| Scope | restore a pg_dump of the synthetic Check-In schema, run the web app on ECS, do two blue-green deploys (one forced breach), a snapshot restore drill, an offsite copy |

Exit criteria (all must pass):

1. SSM Session Manager and Run Command work from a Local Zone instance (item 2 below).
2. Blue-green deploy through `deploy.sh --apply` completes, a forced 500 on the canary rolls back with exit 2.
3. Local snapshot taken with `--location local`; a regional snapshot attempt is **denied** by the guard; restore into a new volume works.
4. WAL and dump land in the directory bucket; the offsite copy reaches the second Vietnamese provider.
5. p95 latency from Ho Chi Minh City and Hanoi to the public host, compared with Fly sin.
6. Measured cost for the week within 10% of section 8.

## 11. Unverified items (resolve in the PoC, nothing here is assumed true)

1. Whether `aws_s3_directory_bucket` accepts `location.type = "LocalZone"` (CreateBucket reference) or `"AvailabilityZone"` (S3 blog example).
2. SSM agent registration and Session Manager from a Local Zone instance without VPC endpoints.
3. S3 gateway endpoint in the Local Zone VPC (blog says yes, the VPC guide lists interface endpoints as unsupported).
4. `ec2:Location` and `ec2:SourceAvailabilityZone` condition keys behave as the residency guard assumes (it is a deny-by-condition; test both the allowed and denied call).
5. Whether DLM can schedule local snapshots for Local Zone volumes (not used; `backup.sh` plus a timer on the db host is the plan).
6. Directory-bucket `put-object` from the `archive_command` at WAL rate, and the `CreateSession` token refresh under the CLI.
7. Instance type capacity in han-1a at launch time (the zone is opted out, so `describe-instance-type-offerings` returns nothing yet).
8. Real Fly bill for app-arrival and the VNG vLB, volume and egress prices.
9. Whether Check-In needs R2 or Cloudflare for anything other than DNS and static assets.
10. Whether an ALB can be created with a single Local Zone subnet (the AWS page states the two-subnet rule for Availability Zone subnets only).
11. Counsel's reading of control-plane metadata and of the transfer dossier (Decree 356/2025 Art. 18).

## 12. Sources

AWS: [Local Zones list](https://docs.aws.amazon.com/local-zones/latest/ug/available-local-zones.html), [Local Zones features](https://aws.amazon.com/about-aws/global-infrastructure/localzones/features/),
[EBS local snapshots](https://docs.aws.amazon.com/ebs/latest/userguide/snapshots-localzones.html), [EBS encryption in Local Zones](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-encryption-local-zones-outposts-wavelength.html),
[S3 in Local Zones](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-lz.html), [ECS regions and zones](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/cluster-regions-zones.html),
[ALB subnets](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/application-load-balancers.html), [SSM VPC endpoints](https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-create-vpc.html),
[VPC gateway endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html), AWS price list (EC2, EBS, ELB, S3, VPC) dated 2026-11-24.
Fly: public pricing page, `deploy/fly/fly.toml` and README of acme-checkinonline. VNG Cloud: public price list and the `vngcloud/vngcloud` provider repository.
