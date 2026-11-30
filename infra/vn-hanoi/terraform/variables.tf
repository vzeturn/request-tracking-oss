variable "region" {
  description = "Parent region that owns the Local Zone control plane."
  type        = string
  default     = "ap-southeast-1"
}

variable "zone_name" {
  description = "Local Zone name (Hanoi)."
  type        = string
  default     = "ap-southeast-1-han-1a"
}

variable "zone_group" {
  description = "Local Zone group to opt in to (free; makes the zone usable by the account)."
  type        = string
  default     = "ap-southeast-1-han-1"
}

variable "env" {
  type    = string
  default = "poc"
}

variable "name" {
  description = "Prefix for resource names."
  type        = string
  default     = "rt-vn"
}

variable "vpc_cidr" {
  type    = string
  default = "10.60.0.0/16"
}

# Hanoi offers only C7i, M7i, R7i; "large" (2 vCPU) is the smallest size.
variable "app_instance_type" {
  type    = string
  default = "m7i.large"
}

variable "db_instance_type" {
  type    = string
  default = "m7i.large"
}

variable "db_data_gb" {
  description = "Postgres data volume (gp3)."
  type        = number
  default     = 50
}

variable "db_replica" {
  description = "Second Postgres host as streaming replica (same zone: protects the instance, not the zone)."
  type        = bool
  default     = false
}

variable "enable_alb" {
  description = "ALB gives weighted blue-green and header pinning; without it a host proxy (Caddy) on an Elastic IP does the swap (cheaper, see cost table)."
  type        = bool
  default     = true
}

variable "certificate_arn" {
  description = "ACM certificate for the listener (ACM is regional: the key lives in Singapore; it is not personal data)."
  type        = string
  default     = ""
}

variable "health_path" {
  type    = string
  default = "/health/ready"
}

variable "container_port" {
  type    = number
  default = 8080
}

variable "s3_gateway_endpoint" {
  description = "Gateway endpoint for S3 on the VPC route table. The Local Zones guide says interface endpoints cannot be created in Local Zone subnets; the S3 Local Zones blog says gateway endpoints work. Verify in the PoC before enabling."
  type        = bool
  default     = false
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key for EBS (key material lives in Singapore). Empty = aws/ebs."
  type        = string
  default     = ""
}
