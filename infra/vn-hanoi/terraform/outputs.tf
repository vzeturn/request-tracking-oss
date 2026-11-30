output "task_execution_role_arn" {
  value = aws_iam_role.task_exec.arn
}

output "zone_id" {
  value = data.aws_availability_zone.han.zone_id
}

output "cluster" {
  value = aws_ecs_cluster.main.name
}

output "db_instance_id" {
  value = aws_instance.db.id
}

output "backup_bucket" {
  value = aws_s3_directory_bucket.backup.bucket
}

output "pgdata_volume_id" {
  value = aws_ebs_volume.pgdata.id
}

output "alb_dns" {
  value = var.enable_alb ? aws_lb.main[0].dns_name : null
}

output "target_group_arns" {
  value = { for k, v in aws_lb_target_group.slot : k => v.arn }
}

output "listener_arn" {
  value = length(aws_lb_listener.https) > 0 ? aws_lb_listener.https[0].arn : null
}
