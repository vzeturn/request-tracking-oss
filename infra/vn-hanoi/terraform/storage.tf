# Backups stay in the Local Zone: S3 directory bucket (One Zone-IA data stays in Hanoi; bucket name, IAM policy and
# lifecycle configuration live in the parent region, so no personal data in names, tags or policies).
# Location type/redundancy follow the CreateBucket reference (LocalZone / SingleLocalZone); the S3 blog shows
# AvailabilityZone / SingleAvailabilityZone for the same bucket: confirm which one plan/apply accepts in the PoC.
resource "aws_s3_directory_bucket" "backup" {
  bucket          = "${var.name}-${var.env}-backup--${data.aws_availability_zone.han.zone_id}--x-s3"
  data_redundancy = "SingleLocalZone"
  force_destroy   = false

  location {
    name = data.aws_availability_zone.han.zone_id
    type = "LocalZone"
  }
}

resource "aws_ebs_volume" "pgdata" {
  availability_zone = var.zone_name
  size              = var.db_data_gb
  type              = "gp3"
  iops              = 3000
  throughput        = 125
  encrypted         = true
  kms_key_id        = var.kms_key_arn == "" ? null : var.kms_key_arn
  tags              = { Name = "${var.name}-pgdata", Backup = "local-snapshot" }

  lifecycle { prevent_destroy = true }
}
