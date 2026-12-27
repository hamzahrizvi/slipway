# What the hosting must do, checked on a make-believe AWS: `terraform init -backend=false`, then `terraform test`.
# No account, no key, nothing is created.

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["eu-west-2a", "eu-west-2b"] }
  }
  # Made-up ids where the AWS plugin insists on the right form.
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_resource "aws_service_discovery_service" {
    defaults = { arn = "arn:aws:servicediscovery:eu-west-2:123456789012:service/srv-example" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/example" }
  }
}

variables {
  github_repository = "example/slipway"
  budget_email      = "alerts@example.test"
  state_bucket      = "example-state"
}

run "hosting" {
  assert {
    condition = {
      for s in jsondecode(aws_ecs_task_definition.app.container_definitions)[0].secrets : s.name => s.valueFrom
      } == {
      DATABASE_URL_ADMIN = aws_ssm_parameter.database_url_admin.arn
      APP_DB_PASSWORD    = aws_ssm_parameter.app_db_password.arn
    }
    error_message = "The task must get the admin's connection and the product's own password, each from Parameter Store."
  }

  assert {
    condition = toset(jsondecode(aws_iam_role_policy.execution_secrets.policy).Statement[0].Resource) == toset([
      aws_ssm_parameter.database_url_admin.arn, aws_ssm_parameter.app_db_password.arn,
    ])
    error_message = "ECS must be allowed to read both parameters, and no other."
  }

  assert {
    condition     = contains(jsondecode(aws_ecs_task_definition.app.container_definitions)[0].environment, { name = "VISITOR_ADDRESS_HEADER", value = "x-visitor-address" })
    error_message = "The service must know in which header the gateway gives the visitor's address."
  }

  # "overwrite", never "append": a visitor who sends the header must not choose the address they are counted under.
  assert {
    condition     = aws_apigatewayv2_integration.app.request_parameters == tomap({ "overwrite:header.x-visitor-address" = "$context.identity.sourceIp" })
    error_message = "The gateway must tell the service the visitor's address."
  }

  assert {
    condition     = aws_ecs_service.app.deployment_maximum_percent == 100 && aws_ecs_service.app.deployment_minimum_healthy_percent == 0
    error_message = "A deploy must stop the old server before it starts the new one."
  }

  assert {
    condition     = aws_ecs_service.app.desired_count == 1 && aws_ecs_service.app.availability_zone_rebalancing == "DISABLED"
    error_message = "AWS must not start a second server beside the first, not even to move it to another zone."
  }
}
