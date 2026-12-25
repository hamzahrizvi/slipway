# Slipway hosting (Terraform, AWS eu-west-2)

> **Not validated or applied yet.** These files were written on a machine with no Terraform, no Docker and
> no AWS account. Nothing here has been through `terraform validate`, `terraform plan` or a real apply, the
> Dockerfile has never been built, and the workflows have never run. Expect to fix things on the first run.
> The likeliest places are listed under "Check first" at the bottom.

## What gets built

One Fargate task runs the server. It sits in a public subnet with a public IP so it can call Stripe and
HubSpot without a NAT gateway, but its security group lets traffic in only from the API Gateway VPC link.
API Gateway gives the public HTTPS address and finds the task through Cloud Map, so there is no load
balancer. Postgres is on RDS in private subnets that have no route to the internet, and accepts connections
only from the task.

## Files

| File | What it is for |
|---|---|
| `versions.tf` | Terraform and provider versions, the S3 state backend with its lockfile, the AWS provider |
| `variables.tf` | Everything account-specific (repository, alert email, state bucket) and the few settings |
| `network.tf` | VPC, two public and two private subnets, internet gateway, the three security groups |
| `database.tf` | RDS Postgres `db.t4g.micro`, encrypted, private; its connection URL in Parameter Store |
| `service.tf` | ECR repository, log group (14 days), ECS cluster, task and service, Cloud Map, API Gateway and VPC link |
| `deploy.tf` | GitHub OIDC provider, the plan role and the deploy role, the budget with alerts at 25 and 40 USD |
| `outputs.tf` | The public address and the values GitHub needs |
| `.gitignore` | Keeps `terraform.tfvars` and saved plans out of git |
| `../Dockerfile`, `../.dockerignore` | The image: `node:24-slim`, `npm ci`, `vite build`, runs `node src/main.ts` as user `node` |
| `../.github/workflows/ci.yml` | Every push and pull request: type-check, tests against a Postgres container, web build |
| `../.github/workflows/nightly.yml` | Nightly `npm run score:nightly`, once that script exists; keeps its output as an artifact |
| `../.github/workflows/deploy.yml` | Manual deploy: build and push the image, plan, then apply after an approval |

## Secrets

- The database password is generated during apply and passed to RDS and, inside the connection URL, to
  Parameter Store (SecureString) through write-only attributes. It is not in the plan, the state or any
  variable. The task receives the URL as `DATABASE_URL_ADMIN` from Parameter Store when it starts.
- The plan role can read that parameter (it has AWS's `ReadOnlyAccess`). The database cannot be reached
  from outside the VPC.
- To change the password, raise the default of `db_password_version` in `variables.tf` by one and apply.
  Do the same in the same apply whenever the database is replaced, or the two copies will not match.
- GitHub holds no AWS keys. The workflow signs in through OIDC as one of two roles.
- The state file still lists resource names and addresses. The state bucket is private and encrypted.

## Bootstrap (one-off)

Needs Terraform 1.11 or later and the AWS CLI (`scoop install terraform aws`), and a terminal signed in to
the AWS account as an administrator (`aws sts get-caller-identity` shows who you are).

1. Create the state bucket. Bucket names are global, so pick your own.

   ```bash
   BUCKET=<your-state-bucket-name>
   aws s3api create-bucket --bucket "$BUCKET" --region eu-west-2 \
     --create-bucket-configuration LocationConstraint=eu-west-2
   aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
   aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
     BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
   ```

2. Write `infra/terraform.tfvars` (git ignores it):

   ```hcl
   github_repository = "<owner>/<repository>"
   budget_email      = "<address for spend alerts>"
   state_bucket      = "<your-state-bucket-name>"
   ```

   If the account already has a GitHub OIDC provider, add `create_github_oidc_provider = false` here and
   also change that default in `variables.tf`, so the workflow agrees with your machine.

3. Initialise, record provider versions for both Windows and the Linux runner, and check the files:

   ```bash
   cd infra
   terraform init -backend-config="bucket=$BUCKET"
   terraform providers lock -platform=windows_amd64 -platform=linux_amd64
   terraform fmt -check
   terraform validate
   ```

   Commit `infra/.terraform.lock.hcl`.

4. First apply, from your machine. It has to be local, because it creates the roles the workflow signs in
   with. Read the plan before applying.

   ```bash
   terraform plan -out=tfplan
   terraform apply tfplan
   terraform output
   ```

   No task runs yet: the registry is empty. That is expected until the first deploy.

5. In GitHub, under Settings:
   - Environments: create `production`, add yourself as a required reviewer, limit it to the `main` branch.
   - Variables (repository): `AWS_PLAN_ROLE_ARN`, `AWS_DEPLOY_ROLE_ARN` and `ECR_REPOSITORY` from
     `terraform output`, and `TF_STATE_BUCKET`.
   - Secrets (repository): `BUDGET_EMAIL`, the same address as in `terraform.tfvars`.

6. Run the deploy workflow on `main` (Actions, deploy, Run workflow). Read the plan in the `plan` job's log,
   then approve the `apply` job.

## Plan, apply, destroy

```bash
cd infra
terraform init -backend-config="bucket=<your-state-bucket-name>"   # once per checkout

terraform plan -out=tfplan      # show what would change
terraform apply tfplan          # make exactly those changes

terraform destroy               # remove everything
```

`terraform destroy` deletes the database **without a final snapshot**, all images, and the two GitHub
roles. After a destroy, re-create with step 4 and then step 6. The state bucket is not managed here; to
remove it too, empty it and delete it in the S3 console.

A local apply without `-var image_tag=<commit sha>` sets the image tag back to `bootstrap`, which stops
the service from starting new tasks. Either pass the tag that is running or deploy through the workflow.

Change `db_engine_version`, `db_password_version` and `create_github_oidc_provider` by editing their
defaults in `variables.tf` and committing, not with `-var`, so your machine and the workflow use the same
values.

## Monthly cost: an estimate, to be checked in the AWS pricing calculator

These figures are from memory, for eu-west-2, running all month, before any credits. They are not quotes.
Put each line into <https://calculator.aws> before creating anything.

| Item | Estimate (USD a month) |
|---|---|
| Fargate task, 0.25 vCPU and 0.5 GB, always on | 10 to 11 |
| Public IPv4 address of the task | about 3.70 |
| RDS `db.t4g.micro`, single zone | 13 to 14 |
| RDS storage, 20 GB gp3 | about 2.70 |
| API Gateway HTTP API (about 1 USD per million requests) | under 0.10 |
| Cloud Map private DNS zone | 0.50 to 1 |
| CloudWatch logs, 14 days | 0 to 1 |
| ECR image storage (last 10 images) | under 1 |
| Parameter Store, Budgets (one budget), S3 state, VPC link | 0 |
| **Total** | **about 31 to 34** |

The budget only sends email; it does not stop anything. Budget figures trail real spend by several hours.
`terraform destroy` is what stops the spend.

## Check first

Things most likely to need a fix on the first real run:

1. `terraform validate`: the write-only attributes (`password_wo`, `value_wo`) and the ephemeral
   `random_password` are recent features, written here from memory.
2. The deploy role's policy in `deploy.tf` was written from memory. A first apply through the workflow may
   stop on a missing permission; the error names the action to add. The role can manage IAM roles named
   `slipway-*`, itself included, so treat it as privileged (see the comment in the file).
3. API Gateway reaching the task through Cloud Map SRV records: confirm with a request to `api_url` after
   the first deploy.
4. `src/main.ts` did not exist when this was written. The task gives it `HOST=0.0.0.0`, `PORT=3000` and
   `DATABASE_URL_ADMIN` (the database's master user over TLS, the name `src/db` already reads; not the
   `slipway_app` role from the spec). It must listen on `0.0.0.0:3000`. Creating the two database roles
   and running migrations in the cloud is not covered here.
5. `db_engine_version` defaults to 18, while developer machines and CI run Postgres 19. See what RDS offers
   with `aws rds describe-db-engine-versions --engine postgres --query "DBEngineVersions[].EngineVersion"`
   and match them if you can.
6. The image keeps dev dependencies (see the comment in the Dockerfile), and there is no container health
   check, because the server has no agreed health route yet.
7. Workflow actions are pinned to major versions (`@v4`). Pin them to commit SHAs before the first deploy.
8. The web app is served by the same task. The plan mentions S3 and CloudFront for it; that is not built.
