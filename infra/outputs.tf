output "api_url" {
  description = "Public HTTPS address of the service."
  value       = aws_apigatewayv2_api.main.api_endpoint
}

output "ecr_repository" {
  description = "Repository name, for the ECR_REPOSITORY variable in GitHub."
  value       = aws_ecr_repository.app.name
}

output "github_plan_role_arn" {
  description = "For the AWS_PLAN_ROLE_ARN variable in GitHub."
  value       = aws_iam_role.github["plan"].arn
}

output "github_deploy_role_arn" {
  description = "For the AWS_DEPLOY_ROLE_ARN variable in GitHub."
  value       = aws_iam_role.github["deploy"].arn
}
