# The running service: image registry, logs, one Fargate task, service discovery, and the public address.
# Public HTTPS comes from an API Gateway HTTP API that reaches the task through a VPC link, so there is
# no load balancer.

locals {
  app_port = 3000
  db_name  = "slipway"
  db_user  = "slipway_admin"
}

resource "aws_ecr_repository" "app" {
  name                 = var.name
  image_tag_mutability = "IMMUTABLE"
  force_delete         = true # so terraform destroy works while images exist

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "app" {
  repository = aws_ecr_repository.app.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 10 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 10 }
      action       = { type = "expire" }
    }]
  })
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/ecs/${var.name}"
  retention_in_days = 14
}

# Role ECS uses to start the task: pull the image, write logs, read the database URL and password.
resource "aws_iam_role" "execution" {
  name = "${var.name}-task-execution"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secrets" {
  name = "read-database-secrets"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "ssm:GetParameters"
      Resource = [aws_ssm_parameter.database_url_admin.arn, aws_ssm_parameter.app_db_password.arn]
    }]
  })
}

resource "aws_ecs_cluster" "main" {
  name = var.name
}

# No task role: the application makes no AWS API calls.
resource "aws_ecs_task_definition" "app" {
  family                   = var.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256 # 0.25 vCPU
  memory                   = 512 # 0.5 GB
  execution_role_arn       = aws_iam_role.execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64" # what the GitHub runner builds
  }

  container_definitions = jsonencode([{
    name         = "app"
    image        = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"
    essential    = true
    portMappings = [{ containerPort = local.app_port, protocol = "tcp" }]

    # The names are the ones src/main.ts reads.
    environment = [
      { name = "NODE_ENV", value = "production" },
      { name = "HOST", value = "0.0.0.0" },
      { name = "PORT", value = tostring(local.app_port) },
      { name = "VISITOR_ADDRESS_HEADER", value = "x-visitor-address" }, # written by the gateway, see request_parameters below
    ]
    secrets = [
      { name = "DATABASE_URL_ADMIN", valueFrom = aws_ssm_parameter.database_url_admin.arn },
      { name = "APP_DB_PASSWORD", valueFrom = aws_ssm_parameter.app_db_password.arn },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.app.name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "app"
      }
    }
  }])
}

resource "aws_service_discovery_private_dns_namespace" "main" {
  name = "${var.name}.internal"
  vpc  = aws_vpc.main.id
}

# SRV records carry the port, which API Gateway needs to find the task.
resource "aws_service_discovery_service" "app" {
  name = "app"

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.main.id
    routing_policy = "MULTIVALUE"

    dns_records {
      type = "SRV"
      ttl  = 60
    }
  }
}

resource "aws_ecs_service" "app" {
  name            = var.name
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.app.arn
  desired_count   = 1
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.service.id]
    assign_public_ip = true # outbound only; the security group lets nothing in from the internet
  }

  service_registries {
    registry_arn   = aws_service_discovery_service.app.arn
    container_name = "app"
    container_port = local.app_port
  }

  # The old server stops before the new one starts, and there are never two: each keeps its visitors in its own memory, and
  # service discovery would send a visitor's requests now to one and now to the other, which does not know that visitor and
  # says that the demo has ended. The demo is away for that moment.
  deployment_maximum_percent         = 100
  deployment_minimum_healthy_percent = 0
  availability_zone_rebalancing      = "DISABLED" # it moves a task by starting a second one first

  # A bad image is given up after a few failed starts and the previous version is started again.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
}

resource "aws_apigatewayv2_api" "main" {
  name          = var.name
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_vpc_link" "main" {
  name               = var.name
  subnet_ids         = aws_subnet.private[*].id
  security_group_ids = [aws_security_group.vpc_link.id]
}

resource "aws_apigatewayv2_integration" "app" {
  api_id             = aws_apigatewayv2_api.main.id
  integration_type   = "HTTP_PROXY"
  integration_method = "ANY"
  connection_type    = "VPC_LINK"
  connection_id      = aws_apigatewayv2_vpc_link.main.id
  integration_uri    = aws_service_discovery_service.app.arn

  # The visitor's address, for the limit on changes. The gateway does not let us set X-Forwarded-For (it is
  # reserved), so it goes in a header of our own. "overwrite" replaces whatever a visitor put there.
  request_parameters = {
    "overwrite:header.x-visitor-address" = "$context.identity.sourceIp"
  }
}

resource "aws_apigatewayv2_route" "default" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.app.id}"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.main.id
  name        = "$default"
  auto_deploy = true

  # One small task behind a public address: cap what the internet can send it.
  default_route_settings {
    throttling_rate_limit  = 20
    throttling_burst_limit = 50
  }
}
