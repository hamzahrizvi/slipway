# Slipway hosting (Terraform, AWS eu-west-2)

> **Written and validated, not running.** The demo is meant for Render and Neon, on free plans:
> [render-and-neon.md](render-and-neon.md). Nothing starts a deploy to AWS by itself: `deploy.yml` runs only when a
> person starts it, and applies nothing until a person has approved the plan.
>
> `terraform validate` accepts these files, `terraform test` passes on a make-believe AWS, and the workflows and the
> Dockerfile pass a checker. None of it has met a real AWS account: no real `terraform plan` or apply, and no run of the
> deploy workflow. Expect to fix things on the first run. The likeliest places are listed under "Check first" at the
> bottom.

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
| `database.tf` | RDS Postgres `db.t4g.micro`, encrypted, private; its connection URL and the product's password in Parameter Store |
| `service.tf` | ECR repository, log group (14 days), ECS cluster, task and service, Cloud Map, API Gateway and VPC link |
| `deploy.tf` | GitHub OIDC provider, the plan role and the deploy role, the budget with alerts at 25 and 40 USD |
| `outputs.tf` | The public address and the values GitHub needs |
| `hosting.tftest.hcl` | `terraform test`: what the hosting must do, checked without an account |
| `.terraform.lock.hcl` | The exact provider versions, for Windows and for the Linux runner |
| `render-and-neon.md`, `../render.yaml` | Not AWS: how the demo goes online on Render and Neon, and its settings there |
| `.gitignore` | Keeps `terraform.tfvars` and saved plans out of git |
| `../Dockerfile`, `../.dockerignore` | The image: `node:24-slim`, `npm ci`, `vite build`, runs `node src/main.ts` as user `node` |
| `../.github/workflows/ci.yml` | Every push to main and pull request: type-check, tests against a Postgres container, web build, the checks of the hosting files, and the image built, started and visited. A version tag also makes a release |
| `../.github/workflows/nightly.yml` | Nightly `npm run score:nightly`, once that script exists; keeps its output as an artifact |
| `../.github/workflows/deploy.yml` | Manual deploy: check that GitHub waits for an approval, build and push the image, plan, then apply after it |

## Secrets

- The database password is generated during apply and passed to RDS and, inside the connection URL, to
  Parameter Store (SecureString) through write-only attributes. It is not in the plan, the state or any
  variable. The task receives the URL as `DATABASE_URL_ADMIN` from Parameter Store when it starts.
- That sign-in is the admin's and is used for the migrations only. The product itself signs in as `slipway_app`,
  with a second password made and kept the same way (`APP_DB_PASSWORD`). Every start of the server gives the
  role that password and leaves `slipway_lab` without one, so the two passwords written in the first migration
  do not work here.
- The plan role can read both parameters (it has AWS's `ReadOnlyAccess`). The database cannot be reached
  from outside the VPC.
- To change both passwords, raise the default of `db_password_version` in `variables.tf` by one and deploy it
  through the workflow: the server reads them when it starts.
  Do the same in the same apply whenever the database is replaced, or the copies will not match.
- GitHub holds no AWS keys. The workflow signs in through OIDC as one of two roles.
- The state file still lists resource names and addresses. The state bucket is private and encrypted.

## Bootstrap (one-off)

Needs Terraform 1.17.3, the version the workflows use, and the AWS CLI (`scoop install terraform aws`), and a terminal signed in to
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

3. Initialise and check the files:

   ```bash
   cd infra
   terraform init -backend-config="bucket=$BUCKET"
   terraform fmt -check
   terraform validate
   terraform test
   ```

   After raising a provider version, run
   `terraform providers lock -platform=windows_amd64 -platform=linux_amd64` and commit `.terraform.lock.hcl`.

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
     The deploy looks for the reviewer first and stops, with nothing changed, when there is none. On a private
     repository GitHub offers required reviewers with GitHub Enterprise only, so make the repository public first.
   - Variables (repository): `AWS_PLAN_ROLE_ARN`, `AWS_DEPLOY_ROLE_ARN` and `ECR_REPOSITORY` from
     `terraform output`, and `TF_STATE_BUCKET`.
   - Secrets (repository): `BUDGET_EMAIL`, the same address as in `terraform.tfvars`.

6. Run the deploy workflow on `main` (Actions, deploy, Run workflow). Read the plan in the `plan` job's log,
   then approve the `apply` job.

## What a deploy does to the demo

A deploy stops the old server before it starts the new one, so **the demo is away for that moment**: from the
stop until the new server has been started, has run its migrations and listens. Expect minutes rather than
seconds; it has not been measured. Two servers must not run side by side, because each keeps its visitors in its
own memory, and service discovery would send a visitor's requests now to one and now to the other, which does not
know that visitor and says that the demo has ended. Visitors who were there start a new sandbox afterwards. If the
new version does not start, AWS starts the previous one again.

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

1. The write-only attributes (`password_wo`, `value_wo`): Terraform accepts them, but no real password has gone
   through them yet.
2. The deploy role's policy in `deploy.tf` was written from memory. A first apply through the workflow may
   stop on a missing permission; the error names the action to add. The role can manage IAM roles named
   `slipway-*`, itself included, so treat it as privileged (see the comment in the file).
3. API Gateway reaching the task through Cloud Map SRV records: confirm with a request to `api_url` after
   the first deploy.
4. The visitor's address: the gateway puts it in the header `X-Visitor-Address`, and the server counts the limit
   on changes by it (`VISITOR_ADDRESS_HEADER`). Confirm it from two networks: reach the limit on one (31 changes in ten
   seconds) and see that the other still gets through.
5. `db_engine_version` is 18, as on developer machines, in CI and at Neon. See that RDS offers it
   with `aws rds describe-db-engine-versions --engine postgres --query "DBEngineVersions[].EngineVersion"`.
6. The image keeps dev dependencies (see the comment in the Dockerfile), and there is no container health
   check. Render uses the first page, `/`, which does not touch the database.
7. Workflow actions are pinned to major versions (`@v4`). Pin them to commit SHAs before the first deploy.
8. The web app is served by the same task. The plan mentions S3 and CloudFront for it; that is not built.
