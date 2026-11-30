data "aws_iam_policy_document" "assume_ec2" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "host" {
  name_prefix        = "${var.name}-host-"
  assume_role_policy = data.aws_iam_policy_document.assume_ec2.json
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy_attachment" "ecs" {
  role       = aws_iam_role.host.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role"
}

# Residency guard (EBS local snapshots doc, "Controlling access with IAM"): a snapshot of a Local Zone volume may only be
# created as a LOCAL snapshot, never in the Region; no sharing, no copy out.
data "aws_iam_policy_document" "residency" {
  statement {
    sid       = "DenyRegionalSnapshotOfLocalZoneVolume"
    effect    = "Deny"
    actions   = ["ec2:CreateSnapshot", "ec2:CreateSnapshots"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:Location"
      values   = ["regional"]
    }
    condition {
      test     = "StringEquals"
      variable = "ec2:SourceAvailabilityZone"
      values   = ["local_zone"]
    }
  }
  statement {
    sid       = "DenySnapshotWithoutLocation"
    effect    = "Deny"
    actions   = ["ec2:CreateSnapshot", "ec2:CreateSnapshots"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:SourceAvailabilityZone"
      values   = ["local_zone"]
    }
    condition {
      test     = "Null"
      variable = "ec2:Location"
      values   = ["true"]
    }
  }
  statement {
    sid       = "DenySnapshotSharingAndCopy"
    effect    = "Deny"
    actions   = ["ec2:ModifySnapshotAttribute", "ec2:CopySnapshot"]
    resources = ["*"]
  }
  statement {
    sid    = "AllowLocalSnapshotsAndBackupBucket"
    effect = "Allow"
    actions = [
      "ec2:CreateSnapshot", "ec2:CreateSnapshots", "ec2:DeleteSnapshot", "ec2:DescribeSnapshots",
      "ec2:DescribeVolumes", "ec2:CreateTags",
    ]
    resources = ["*"]
  }
  statement {
    sid       = "BackupBucketData"
    effect    = "Allow"
    actions   = ["s3express:CreateSession"]
    resources = [aws_s3_directory_bucket.backup.arn]
  }
}

resource "aws_iam_role_policy" "residency" {
  name   = "residency-guard"
  role   = aws_iam_role.host.id
  policy = data.aws_iam_policy_document.residency.json
}

resource "aws_iam_instance_profile" "host" {
  name_prefix = "${var.name}-host-"
  role        = aws_iam_role.host.name
}

# Task execution role: pulls the image and injects the database URL from SSM Parameter Store (SecureString, parent region).
resource "aws_iam_role" "task_exec" {
  name_prefix        = "${var.name}-taskexec-"
  assume_role_policy = data.aws_iam_policy_document.assume_ecs_tasks.json
}

data "aws_iam_policy_document" "assume_ecs_tasks" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy_attachment" "task_exec" {
  role       = aws_iam_role.task_exec.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "task_exec_ssm" {
  statement {
    actions   = ["ssm:GetParameters", "ssm:GetParameter"]
    resources = ["arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.name}/${var.env}/*"]
  }
}

resource "aws_iam_role_policy" "task_exec_ssm" {
  name   = "read-app-parameters"
  role   = aws_iam_role.task_exec.id
  policy = data.aws_iam_policy_document.task_exec_ssm.json
}
