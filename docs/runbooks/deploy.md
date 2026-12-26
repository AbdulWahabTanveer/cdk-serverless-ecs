# Deploy

Deploys run from GitHub Actions through OIDC. Each stage is its own AWS account.

## Once per account, as an administrator

1. Replace the placeholders for the stage in `infra/lib/config.ts`: `account`, `certificateArn` (ACM, us-east-1) and `auth`. If the account already has a GitHub OIDC provider, set `github.existingOidcProviderArn` too.
2. Bootstrap and create the deploy role:
   ```bash
   cd infra && npm ci && npm ci --prefix ../app
   npx cdk bootstrap aws://<account-id>/us-east-1
   npx cdk deploy Links-<stage>-GitHubDeploy -c stage=<stage>
   ```
   CDK bootstrap gives CloudFormation `AdministratorAccess` by default, so that is what a deploy can do. Pass `--cloudformation-execution-policies` to narrow it.
3. In GitHub, create the environment `<stage>` with the variable `AWS_DEPLOY_ROLE_ARN` (the stack's output). For prod, also add required reviewers and limit it to `main`.
4. For alarm e-mails, deploy the Data stack once with `-c alarmEmail=<address>`.

## Every deploy

Actions, **deploy**, pick the stage. The diff is in the job summary. With reviewers set, prod waits before the job starts, so read the diff from a dev deploy or run `npx cdk diff -c stage=prod` before you approve.

After the first deploy, point DNS at the `LoadBalancerDns` output, check `/healthz`, then create a link and follow it on both URLs.

## Changing the IP salt

Do it just after 00:00 UTC, otherwise that day's visitors are counted twice.

```bash
aws secretsmanager put-secret-value --secret-id links/<stage>/ip-salt --secret-string "$(openssl rand -base64 36)"
aws ecs update-service --cluster links-<stage> --service links-<stage>-api --force-new-deployment
```

Tasks read it at start. Lambda picks it up within five minutes.
