# ADR 0155: Vietnam data residency on the AWS Hanoi Local Zone

Status: Proposed (2026-11-28, RT-1445). Accepted only after the owner approves the PoC cost and the PoC exit criteria pass.

## Context

Running an app outside Vietnam while its database is inside Vietnam can still be a cross-border transfer under the Personal Data Protection
Law 91/2025/QH15 (in force 2026-01-01; Decree 356/2025 Art. 18 for the impact assessment, Decree 330/2026 for fines). Products that hold guest
identity data (Check-In Online first) need the app, the database, the backups and the logs in Vietnam. Today they run on Fly in Singapore
with R2 backups.

AWS opened the Hanoi Local Zone `ap-southeast-1-han-1a`. It offers EC2 (C7i/M7i/R7i), EBS, ECS on EC2, ALB, local EBS snapshots and S3
One Zone-IA directory buckets. It does not offer RDS, Fargate, NAT Gateway, NLB, interface VPC endpoints or a second zone, and its control
plane (APIs, metadata, IAM, KMS, ECR) is in Singapore. The full matrix with sources is in
[docs/vn-data-residency-aws-hanoi.md](../vn-data-residency-aws-hanoi.md).

## Decision

1. Use the Hanoi Local Zone as the primary residency target: ECS (EC2 launch type) for the app, a self-run Postgres 16 on EC2 with a gp3 EBS
   volume, an ALB for weighted blue-green, local EBS snapshots and a Hanoi directory bucket for backups.
2. Keep personal data out of everything the Singapore control plane sees: no personal data in names, tags, task environment, SSM parameters
   or command text; no CloudWatch; container logs stay on the host; Terraform state is local; the public hostname is DNS-only (no Cloudflare
   proxy) for residency-bound tenants; the residency-guard IAM policy denies regional snapshots, snapshot copies and sharing.
3. Backup has three layers, all in Vietnam: local EBS snapshots, WAL plus age-encrypted dumps in the Hanoi bucket, and a nightly offsite copy
   at a second Vietnamese provider (S3-compatible). Only the third survives the loss of the single Hanoi zone.
4. Deploy with the AWS CLI only (`scripts/vn-hanoi/deploy.sh`), following the RT-1360 standard (ADR 0153): idle colour boots beside the live
   one, a release command runs first, a canary slice then a full switch, healthy means done (no soak), a breach restores the old weights.
   Exit codes 0 released, 1 failed before traffic moved, 2 breach rolled back, 3 rollback failed. Dry-run is the default; `--apply` executes.
5. Nothing is provisioned until the owner approves the PoC cost. Scripts and Terraform are plan-only in this change.
6. Fallback: VNG Cloud (GreenNode), Hanoi with two zones, managed vDB PostgreSQL, Terraform provider `vngcloud/vngcloud`. It becomes the primary
   if counsel treats Singapore control-plane metadata as a transfer, or if real HA inside Vietnam is required.

## Consequences

- Cost is about 6 to 40 times the current Fly cost of app-arrival (about 111 USD per month for one host up to about 560 for production grade,
  against about 13 to 18). The residency premium is mostly the fixed price of `large` EC2 hosts.
- We own Postgres operations that RDS or Fly Postgres did: backups, restore drills, upgrades, replica. The restore drill is part of the PoC.
- Single zone: a zone loss is survived only through the offsite copy, with an RPO of up to 24 hours for that layer.
- Ten items are unverified and are PoC exit criteria (SSM and S3 gateway endpoint behaviour in a Local Zone, directory-bucket location type,
  snapshot condition keys, WAL archive rate, ALB with one Local Zone subnet, capacity, real Fly and VNG prices, counsel's reading).

## Limits

- Engineering input, not legal advice; counsel confirms the transfer analysis.
- No production tenant moves on the strength of this ADR. The PoC uses synthetic data only.
- The blue-green script targets the ALB variants; the host-proxy variant of the cheaper tiers is not written.
