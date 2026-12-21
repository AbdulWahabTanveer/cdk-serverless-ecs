# Deploy

Deploys run from GitHub Actions with OIDC; nobody needs AWS keys. Each stage is its own account.

## Once per account (an administrator)

1. **Replace the placeholders** in `infra/lib/config.ts` for the stage: `account`, `fargate.certificateArn` (an ACM certificate for the service's host name, in us-east-1) and `auth` (your identity provider's issuer, audience and JWKS URL). Commit.
2. **Bootstrap CDK** with the administrator's credentials:
   ```bash
   cd infra && npm ci && npm ci --prefix ../app
   npx cdk bootstrap aws://<account-id>/us-east-1
   ```
   Review the bootstrap's CloudFormation execution policy: by default it is `AdministratorAccess`, which is what every deploy through the GitHub role can then do. Pass `--cloudformation-execution-policies` with a narrower managed policy if your organisation requires it.
3. **Create the GitHub deploy role:**
   ```bash
   npx cdk deploy Links-<stage>-GitHubDeploy -c stage=<stage>
   ```
   If the account already has a GitHub OIDC provider, set `github.existingOidcProviderArn` in the config first (an account can have only one per URL).
4. **In GitHub** (Settings → Environments), create the environment `<stage>`:
   - Variable `AWS_DEPLOY_ROLE_ARN` = the stack's `DeployRoleArn` output.
   - For `prod`: required reviewers, and deployment branches limited to `main`.

## Every deploy

Actions → **deploy** → Run workflow → pick the stage. The job runs the tests, prints `cdk diff` to the job summary, then deploys Data, Workers, Serverless and Fargate. In `prod` it waits for a reviewer before it starts. CDK refuses to deploy if the role's account is not the stage's configured account, so dev credentials can never deploy the prod config.

To get alarm e-mails, an administrator deploys the Data stack once with `-c alarmEmail=<address>` (the address is not stored in the repository), or subscribes to the `links-<stage>-alarms` topic in the console.

## Seeing a diff

- **Against what is deployed:** needs read access to the account. `npx cdk diff -c stage=<stage>` locally, or read the deploy job's summary.
- **Without credentials, between two commits:** synthesize both and compare templates. CI uploads `cdk.out` as an artifact on every run, so:
  ```bash
  # cdk.out from main's last CI run, unzipped to ../base
  npx cdk diff -c stage=dev --exclusively --template ../base/dev/Links-dev-Fargate.template.json Links-dev-Fargate
  ```

## First deploy of a new stage

Deploy order is handled by CDK (Data first). Then:

1. Point the service's DNS name at the ALB (`LoadBalancerDns` output) and/or use the HTTP API URL (`ApiUrl`).
2. Smoke test both doors: `curl -i https://<host>/healthz` (Fargate), then create a link with a token and follow it.

## Rotating the IP salt

The salt is deliberately not rotated automatically (rotating mid-day double-counts that day's unique visitors). To rotate, just after 00:00 UTC:

```bash
aws secretsmanager put-secret-value --secret-id links/<stage>/ip-salt --secret-string "$(openssl rand -base64 36)"
aws ecs update-service --cluster links-<stage> --service links-<stage>-api --force-new-deployment   # tasks read it at start
```

Lambda picks up the new value within five minutes (the cache age in `redirect.ts`).
