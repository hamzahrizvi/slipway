# RDS Postgres in the private subnets, plus the admin's connection URL and the product's own password in
# Parameter Store.
#
# The passwords are generated as ephemeral values and handed to RDS and to Parameter Store through
# write-only attributes, so they are never written to the plan or the state. All are (re)written only when
# var.db_password_version changes. If the database is ever replaced, raise that variable in the same
# apply, or the new database and the stored URL will not match.

ephemeral "random_password" "db" {
  length  = 32
  special = false
}

ephemeral "random_password" "app" {
  length  = 32
  special = false
}

resource "aws_db_subnet_group" "main" {
  name       = var.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_instance" "main" {
  identifier     = var.name
  engine         = "postgres"
  engine_version = var.db_engine_version
  instance_class = "db.t4g.micro"

  allocated_storage = 20
  storage_type      = "gp3"
  storage_encrypted = true

  db_name             = local.db_name
  username            = local.db_user
  password_wo         = ephemeral.random_password.db.result
  password_wo_version = var.db_password_version

  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.db.id]
  publicly_accessible    = false
  multi_az               = false

  backup_retention_period    = 7
  auto_minor_version_upgrade = true

  # ponytail: destroy takes the data with it (no final snapshot, no deletion protection), because the plan
  # wants destroy and re-create to be one command each and this holds sandbox data only. Turn both on
  # before real customer data lives here.
  skip_final_snapshot = true
  deletion_protection = false
}

# src/db reads DATABASE_URL_ADMIN and starts no local Postgres when it is set. The password is letters
# and digits only, so it needs no escaping in the URL. RDS refuses connections without TLS.
resource "aws_ssm_parameter" "database_url_admin" {
  name             = "/${var.name}/database-url-admin"
  type             = "SecureString"
  value_wo         = "postgres://${local.db_user}:${ephemeral.random_password.db.result}@${aws_db_instance.main.address}:5432/${local.db_name}?sslmode=require"
  value_wo_version = var.db_password_version
}

# What the product signs in with (role slipway_app). src/main.ts gives the role this password at every start,
# in place of the one written in the first migration.
resource "aws_ssm_parameter" "app_db_password" {
  name             = "/${var.name}/app-db-password"
  type             = "SecureString"
  value_wo         = ephemeral.random_password.app.result
  value_wo_version = var.db_password_version
}
