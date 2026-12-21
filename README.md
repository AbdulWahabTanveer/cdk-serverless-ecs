# cdk-serverless-ecs

One small service deployed two ways from one **AWS CDK** (TypeScript) app: **API Gateway + Lambda** and **ECS Fargate** behind an ALB, sharing the same code, DynamoDB table, SQS queue and workers. The trade-offs between the two are written down, with costs. An **AWS SAM** version of the serverless half is included for comparison.

[![ci](https://github.com/AbdulWahabTanveer/cdk-serverless-ecs/actions/workflows/ci.yml/badge.svg)](https://github.com/AbdulWahabTanveer/cdk-serverless-ecs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

This is a reference project: code to read, run locally and copy from, not a hosted product. Nothing here is deployed, and the account IDs in the config are placeholders.

## The service

A URL shortener with click statistics, small enough to read in one sitting and real enough to need idempotency, an async path, a scheduled job, secrets and alarms.

| Route | Auth | |
|---|---|---|
| `POST /links` | JWT | Create a short link; `Idempotency-Key` makes retries safe |
| `GET /{code}` | public | 302 to the target; queues a click (no raw IPs stored) |
| `GET /links/{code}/stats` | JWT | Clicks and unique visitors, last 30 days |
| `GET /reports/{day}` | JWT | The day's top links, built by a scheduled job |

## What it covers

| Area | How |
|---|---|
| Serverless | HTTP API with a JWT authorizer and stage throttling; one ARM64 Node.js 24 function per route, bundled locally with esbuild; Powertools for AWS Lambda for JSON logs, EMF metrics, X-Ray tracing and idempotency; no VPC |
| Containers | The same code as one container on ECS Fargate (Graviton): read-only root filesystem, non-root, egress HTTPS only, secrets from Secrets Manager, Container Insights; ALB with TLS 1.2+ and WAF; autoscaling on CPU and requests per target; circuit breaker and alarm-based rollback |
| Async and scheduled | SQS click queue with a DLQ and partial batch failures, consumer concurrency capped; EventBridge Scheduler daily job with retries and its own DLQ |
| Data | DynamoDB single-table design with a sparse GSI, on-demand, PITR, TTL; one customer-managed KMS key per stage for tables, queues, topic and secret |
| Observability | Alarms on 5xx, p99 latency, throttles, unhealthy tasks, DLQ depth and backlog age, each linking its runbook; a dashboard per front door and one for the workers |
| Security | Least-privilege IAM per function, asserted action by action; no wildcard actions or AWS managed policies (enforced by tests); cdk-nag AwsSolutions on every synth with each accepted finding justified next to the code |
| Environments | `dev` and `prod` from one typed config, one account each; prod retains data, has deletion and termination protection, NAT per AZ |
| Delivery | GitHub Actions CI with every action pinned to a commit SHA; synth of both stages with no AWS credentials; a manual deploy workflow through GitHub OIDC and a protected environment |
| Local | The container image against DynamoDB Local and ElasticMQ in docker compose, with an integration test |

## Ten-minute tour for reviewers

1. [`docs/architecture.md`](docs/architecture.md): both paths as diagrams, and why each piece is there.
2. [`docs/adr/0001-serverless-or-fargate.md`](docs/adr/0001-serverless-or-fargate.md) and [`docs/cost.md`](docs/cost.md): when to pick which, and what each costs at a stated traffic level.
3. [`app/src/core/api.ts`](app/src/core/api.ts): the service, independent of Lambda or HTTP. [`app/src/lambda`](app/src/lambda) and [`app/src/server`](app/src/server) are thin adapters.
4. [`infra/lib/serverless-stack.ts`](infra/lib/serverless-stack.ts) and [`infra/lib/fargate-stack.ts`](infra/lib/fargate-stack.ts), then their tests in [`infra/test`](infra/test), especially [`security.test.ts`](infra/test/security.test.ts).
5. [`infra/lib/constructs/github-deploy-role.ts`](infra/lib/constructs/github-deploy-role.ts) and [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml): how CI reaches AWS without keys.
6. [`sam/template.yaml`](sam/template.yaml) and [ADR 0005](docs/adr/0005-cdk-vs-sam.md): the same serverless half in SAM.

## Repository layout

```
app/src/core       The service: links, clicks, idempotency, DynamoDB access (shared by both front doors)
app/src/lambda     Lambda handlers: one per route, the click consumer, the daily report
app/src/server     The container's HTTP server: routing, JWT check, graceful shutdown
app/test           Vitest unit tests (aws-sdk-client-mock) and the docker compose integration test
app/Dockerfile     The Fargate image: one esbuild bundle on node:24-alpine
infra/lib          CDK: Data, Workers, Serverless, Fargate and GitHubDeploy stacks; config.ts per stage
infra/test         Jest assertions, posture checks, cdk-nag, SAM drift check
sam/               The serverless half in AWS SAM, for comparison
docker-compose.yml The local stack: API container, DynamoDB Local, ElasticMQ
docs/              Architecture, ADRs, runbooks, costs
```

## Run it locally

Needs Node.js 24 and Docker. No AWS account or credentials.

```bash
make install
make local-up        # API on http://127.0.0.1:18080, auth disabled locally
curl -s -XPOST 127.0.0.1:18080/links -H 'content-type: application/json' -d '{"url":"https://example.com"}'
curl -si 127.0.0.1:18080/<code>
make local-down
```

Checks CI runs:

```bash
make lint typecheck test   # ESLint, tsc, Vitest (service) and Jest (CDK)
make synth                 # both stages, esbuild bundling, cdk-nag; output in infra/cdk.out/<stage>
make cfn-lint              # cfn-lint on the synthesized templates (Docker)
make sam-validate          # sam validate --lint (Docker)
make local-test            # integration test against the compose stack
make check                 # all of the above
```

Every CDK command in the Makefile runs with AWS credentials blanked, and `infra/cdk.context.json` answers the one lookup, so synth and tests never contact AWS.

## Deploy to AWS

Per account, once, as an administrator: fill in the placeholders in [`infra/lib/config.ts`](infra/lib/config.ts), `cdk bootstrap`, deploy the `Links-<stage>-GitHubDeploy` stack, and set its role ARN on the GitHub environment. Then every deploy is Actions → **deploy** → pick the stage; it prints `cdk diff` and deploys, with prod waiting for a reviewer. Details in [the deploy runbook](docs/runbooks/deploy.md).

## Docs

- [Architecture](docs/architecture.md) · [Costs](docs/cost.md)
- Decisions: [Serverless or Fargate](docs/adr/0001-serverless-or-fargate.md) · [Single-table design](docs/adr/0002-single-table-design.md) · [Deployments and blue/green](docs/adr/0003-deployments.md) · [NAT strategy](docs/adr/0004-nat-strategy.md) · [CDK vs SAM](docs/adr/0005-cdk-vs-sam.md)
- Runbooks: [Deploy](docs/runbooks/deploy.md) · [Roll back](docs/runbooks/rollback.md) · [DLQ redrive](docs/runbooks/dlq-redrive.md) · [Lambda throttling](docs/runbooks/lambda-throttling.md) · [ECS deployment stuck](docs/runbooks/ecs-deployment-stuck.md)

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Abdul Wahab Tanveer
