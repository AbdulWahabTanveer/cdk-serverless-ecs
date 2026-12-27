# cdk-serverless-ecs

[![ci](https://github.com/AbdulWahabTanveer/cdk-serverless-ecs/actions/workflows/ci.yml/badge.svg)](https://github.com/AbdulWahabTanveer/cdk-serverless-ecs/actions/workflows/ci.yml)

The same small service deployed two ways from one CDK app: API Gateway with Lambda, and ECS Fargate behind a load balancer. People ask "Lambda or containers?" all the time and the answers are usually vague, so I built both on identical code and wrote down where they differ and what each would cost. This is a reference implementation I built on my own, not client work.

The service is a URL shortener with click counts. `POST /links` creates a link, `GET /{code}` redirects and puts a click on an SQS queue, a consumer adds up the clicks, and a scheduled job writes a top-links report every night. It's small, but it needs idempotency, an async path, a cron job and a secret, which is where the two deployments get interesting.

```mermaid
flowchart LR
  C((client)) --> API[HTTP API] --> L[one Lambda per route]
  C --> ALB[ALB + WAF] --> F[Fargate tasks]
  L --> T[(DynamoDB)]
  F --> T
  L -- click --> Q[[SQS]]
  F -- click --> Q
  Q --> W[record-clicks] --> T
  S[Scheduler, 00:15 UTC] --> R[daily-report] --> T
```

Start with [`app/src/core/api.ts`](app/src/core/api.ts). It knows nothing about HTTP frameworks or Lambda. [`app/src/lambda`](app/src/lambda) and [`app/src/server`](app/src/server) are thin layers on top of it, and that split is what makes switching between the two cheap.

The other file I'd look at is [`infra/test/security.test.ts`](infra/test/security.test.ts). It walks every resource in every stack and fails on a wildcard IAM action, an AWS managed policy, an unencrypted queue or an open port, so it also covers whatever gets added next. The exact permissions of each function are in [`serverless.test.ts`](infra/test/serverless.test.ts).

## Running it

You need Node 24 and Docker. No AWS account.

```bash
make install
make local-up     # the container, DynamoDB Local and ElasticMQ
curl -s -XPOST 127.0.0.1:18080/links -H 'content-type: application/json' -d '{"url":"https://example.com"}'
curl -si 127.0.0.1:18080/<code>
make local-down
```

`make lint typecheck test synth` is the fast part of CI. `make check` adds cfn-lint, the SAM validation and an integration test against the local containers. Synth runs with the credentials blanked, so none of this can touch an account by accident.

## Where it stands

I haven't deployed this to a real account. It synthesizes for dev and prod, passes cdk-nag and cfn-lint, and the container runs locally, but the account IDs and certificates in [`config.ts`](infra/lib/config.ts) are placeholders and the numbers in [cost.md](docs/cost.md) are estimates from the price list. [deploy.md](docs/runbooks/deploy.md) has the steps.

Things I know about and left:

- The container doesn't trace. Lambda gets X-Ray for one line of config; Fargate needs a collector sidecar.
- `HEAD /{code}` works on Fargate and counts as a click. API Gateway only has the GET route, so there it's a 404.
- Click counts are approximate when a write fails halfway. [decisions.md](docs/decisions.md) explains how, along with Lambda vs Fargate, the table design, NAT and rollbacks.
- `sam/template.yaml` is the serverless half again in SAM, for comparison. Two definitions of one thing drift, and the test that guards it only checks the basics.

The alarms link to the runbooks: [bad release](docs/runbooks/bad-release.md), [DLQ and backlog](docs/runbooks/dlq-redrive.md), [Lambda throttling](docs/runbooks/lambda-throttling.md).

MIT licensed.
