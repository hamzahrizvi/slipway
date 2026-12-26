variable "region" {
  type    = string
  default = "eu-west-2"
}

variable "name" {
  description = "Prefix for every resource name."
  type        = string
  default     = "slipway"
}

variable "github_repository" {
  description = "owner/name of the GitHub repository allowed to deploy."
  type        = string
}

variable "budget_email" {
  description = "Address that gets the 25 and 40 USD spend alerts."
  type        = string
}

variable "state_bucket" {
  description = "S3 bucket holding the Terraform state (the one passed to terraform init)."
  type        = string
}

variable "create_github_oidc_provider" {
  description = "An account can hold only one GitHub OIDC provider. Set false if it already has one."
  type        = bool
  default     = true
}

variable "image_tag" {
  description = "Image tag to run. The deploy workflow passes the commit SHA."
  type        = string
  default     = "bootstrap" # no such image: the first apply creates the service with no running task
}

variable "db_engine_version" {
  description = "Postgres major version on RDS. Keep it the same as dev and CI when RDS offers it."
  type        = string
  default     = "18"
}

variable "db_password_version" {
  description = "Raise by one to set new database passwords (the admin's and the product's). Must also be raised whenever the database is replaced."
  type        = number
  default     = 1
}
