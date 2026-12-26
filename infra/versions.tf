# Checked by Terraform, not applied yet. See README.md.
terraform {
  # 1.10 brought the S3 lockfile, 1.11 the write-only attributes used for the database password.
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
  }

  # The bucket is account-specific, so it is passed at init:
  #   terraform init -backend-config="bucket=<state bucket>"
  backend "s3" {
    key          = "slipway/terraform.tfstate"
    region       = "eu-west-2"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = { Project = var.name }
  }
}

data "aws_caller_identity" "current" {}
