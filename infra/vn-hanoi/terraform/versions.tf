# AWS Hanoi Local Zone stack (RT-1445, ADR 0155). PLAN ONLY until the owner approves the PoC cost: nothing here has been applied.
# State is kept LOCAL on purpose: an S3/DynamoDB backend would live in Singapore, and the state can hold resource details.
# No secret is ever a Terraform value (the database password is created on the host by db-bootstrap.sh).
terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

# The Local Zone is managed by the Singapore control plane: every API call goes to ap-southeast-1 (see the doc, section 3).
provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project = "rt-vn-hanoi"
      Env     = var.env
      Managed = "terraform"
    }
  }
}
