# ECS on EC2 (Fargate is not available in Local Zones). One container-instance host for the app (blue and green tasks share it
# on dynamic ports) and one Postgres host (EBS data volume, self-run, not an ECS task).
data "aws_ssm_parameter" "ecs_ami" {
  # AWS-published public parameter, read-only; the AMI id is not a secret.
  name = "/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id"
}

resource "aws_ecs_cluster" "main" {
  name = "${var.name}-${var.env}"
}

resource "aws_launch_template" "app" {
  name_prefix   = "${var.name}-app-"
  image_id      = data.aws_ssm_parameter.ecs_ami.value
  instance_type = var.app_instance_type

  iam_instance_profile { name = aws_iam_instance_profile.host.name }

  network_interfaces {
    associate_public_ip_address = true
    security_groups             = [aws_security_group.app.id]
    subnet_id                   = aws_subnet.workload.id
  }

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size = 30
      volume_type = "gp3"
      encrypted   = true
      kms_key_id  = var.kms_key_arn == "" ? null : var.kms_key_arn
    }
  }

  user_data = base64encode(templatefile("${path.module}/../host/ecs-host.sh.tpl", {
    cluster = aws_ecs_cluster.main.name
  }))
}

# A single instance on purpose (one zone, no multi-AZ in Hanoi): an ASG of 1 replaces a dead host and re-registers it.
resource "aws_autoscaling_group" "app" {
  name_prefix         = "${var.name}-app-"
  min_size            = 1
  max_size            = 2
  desired_capacity    = 1
  vpc_zone_identifier = [aws_subnet.workload.id]

  launch_template {
    id      = aws_launch_template.app.id
    version = "$Latest"
  }

  tag {
    key                 = "AmazonECSManaged"
    value               = "true"
    propagate_at_launch = true
  }
}

resource "aws_instance" "db" {
  ami                    = data.aws_ssm_parameter.ecs_ami.value
  instance_type          = var.db_instance_type
  subnet_id              = aws_subnet.workload.id
  vpc_security_group_ids = [aws_security_group.db.id]
  iam_instance_profile   = aws_iam_instance_profile.host.name

  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_size = 30
    volume_type = "gp3"
    encrypted   = true
    kms_key_id  = var.kms_key_arn == "" ? null : var.kms_key_arn
  }

  user_data = file("${path.module}/../host/db-host.sh")

  tags = { Name = "${var.name}-db-primary", Role = "postgres-primary" }
}

resource "aws_volume_attachment" "pgdata" {
  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.pgdata.id
  instance_id = aws_instance.db.id
}
