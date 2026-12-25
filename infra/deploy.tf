# What lets GitHub Actions deploy without stored keys, and the spend alerts.

locals {
  account_id       = data.aws_caller_identity.current.account_id
  github_oidc_host = "token.actions.githubusercontent.com"
  github_oidc_arn = (var.create_github_oidc_provider
    ? aws_iam_openid_connect_provider.github[0].arn
  : "arn:aws:iam::${local.account_id}:oidc-provider/${local.github_oidc_host}")

  # Which GitHub jobs may take which role. "plan" is any workflow run on the main branch; "deploy" is
  # only a job in the "production" environment, which GitHub holds until a reviewer approves it.
  github_subjects = {
    plan   = "repo:${var.github_repository}:ref:refs/heads/main"
    deploy = "repo:${var.github_repository}:environment:production"
  }

  state_bucket_arn = "arn:aws:s3:::${var.state_bucket}"
}

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.create_github_oidc_provider ? 1 : 0
  url            = "https://${local.github_oidc_host}"
  client_id_list = ["sts.amazonaws.com"]
}

resource "aws_iam_role" "github" {
  for_each = local.github_subjects
  name     = "${var.name}-github-${each.key}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.github_oidc_arn }
      Condition = {
        StringEquals = {
          "${local.github_oidc_host}:aud" = "sts.amazonaws.com"
          "${local.github_oidc_host}:sub" = each.value
        }
      }
    }]
  })
}

# Plan role: read everything (terraform plan), push images, and hold the state lock. It cannot change
# infrastructure. ReadOnlyAccess does let it read the state file and the stored database URL; the
# database itself is not reachable from outside the VPC.
resource "aws_iam_role_policy_attachment" "github_plan_read" {
  role       = aws_iam_role.github["plan"].name
  policy_arn = "arn:aws:iam::aws:policy/ReadOnlyAccess"
}

resource "aws_iam_role_policy" "github_plan" {
  name = "push-image-and-lock-state"
  role = aws_iam_role.github["plan"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "EcrLogin"
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Sid    = "EcrPush"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:InitiateLayerUpload",
          "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload",
          "ecr:PutImage",
        ]
        Resource = aws_ecr_repository.app.arn
      },
      {
        Sid      = "StateLock"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = "${local.state_bucket_arn}/slipway/terraform.tfstate.tflock"
      },
    ]
  })
}

# Deploy role: terraform apply for the resources in this folder.
# ponytail: scoped by service, region and name prefix, not by single action. It can manage IAM roles
# named "<name>-*", itself included, so its real limit is the trust policy above (this repository, the
# protected environment). Add a permissions boundary before this account holds anything else.
resource "aws_iam_role_policy" "github_deploy" {
  name = "terraform-apply"
  role = aws_iam_role.github["deploy"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "RegionalServices"
        Effect = "Allow"
        Action = [
          "ec2:*",
          "ecs:*",
          "ecr:*",
          "rds:*",
          "apigateway:*",
          "servicediscovery:*",
          "logs:*",
          "ssm:DescribeParameters",
        ]
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestedRegion" = var.region } }
      },
      {
        Sid      = "NoVirtualMachines"
        Effect   = "Deny"
        Action   = "ec2:RunInstances"
        Resource = "*"
      },
      {
        Sid      = "GlobalServices" # Cloud Map keeps its private DNS zone in Route 53
        Effect   = "Allow"
        Action   = ["route53:*", "budgets:*"]
        Resource = "*"
      },
      {
        Sid      = "Parameters"
        Effect   = "Allow"
        Action   = "ssm:*"
        Resource = "arn:aws:ssm:${var.region}:${local.account_id}:parameter/${var.name}/*"
      },
      {
        Sid      = "OwnRoles"
        Effect   = "Allow"
        Action   = "iam:*"
        Resource = "arn:aws:iam::${local.account_id}:role/${var.name}-*"
      },
      {
        Sid      = "OidcProvider"
        Effect   = "Allow"
        Action   = "iam:*OpenIDConnectProvider*"
        Resource = "arn:aws:iam::${local.account_id}:oidc-provider/${local.github_oidc_host}"
      },
      {
        Sid      = "ServiceLinkedRoles"
        Effect   = "Allow"
        Action   = "iam:CreateServiceLinkedRole"
        Resource = "arn:aws:iam::${local.account_id}:role/aws-service-role/*"
      },
      {
        Sid      = "StateList"
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = local.state_bucket_arn
      },
      {
        Sid      = "StateReadWrite"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${local.state_bucket_arn}/slipway/*"
      },
    ]
  })
}

# One budget for the whole account, alerting at 25 and 40 USD of actual spend in a month.
resource "aws_budgets_budget" "monthly" {
  name         = "${var.name}-monthly"
  budget_type  = "COST"
  limit_amount = "40"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Count spend before credits, or the alerts stay silent until the credits run out.
  cost_types {
    include_credit = false
    include_refund = false
  }

  dynamic "notification" {
    for_each = [25, 40]
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value
      threshold_type             = "ABSOLUTE_VALUE"
      notification_type          = "ACTUAL"
      subscriber_email_addresses = [var.budget_email]
    }
  }
}
