# 1. Serverless or Fargate: how to choose for a service like this

**Status:** accepted

## Context

The same HTTP service can run as API Gateway + Lambda or as a container on ECS Fargate behind an ALB. This repository builds both from one CDK app on purpose, so the trade-offs can be compared on identical code and data. A real team would usually run one. This ADR is the guide for picking.

## Decision

Default to **API Gateway HTTP API + Lambda** for request/response services with spiky or low-to-moderate traffic, and move to **Fargate** when one of the conditions below holds. Keep the business logic in a transport-free core (`app/src/core`) either way, so the move is an adapter change, not a rewrite.

| Question | Points to Lambda | Points to Fargate |
|---|---|---|
| Traffic shape | Idle periods, bursts, unknown growth | Steady, high, predictable load |
| Cost at this service's volume | Pay per request; near zero when idle ([cost.md](../cost.md)) | A floor of roughly $70 (dev) to $145 (prod) a month for ALB, NAT, public IPv4 and WAF before the first request |
| Rough break-even | Below ~75–120 sustained requests/second | Above that, the per-request API Gateway and Lambda charges overtake tasks plus the fixed floor |
| Request duration | Seconds (HTTP API integrations time out at 30 s) | Long requests, streaming, WebSockets on the same port |
| Connections | Stateless; no pool to keep warm | Long-lived pools (relational databases), in-process caches |
| Cold starts | Acceptable p99 (this bundle: a few hundred ms on first request) | Latency-critical p99 without provisioned concurrency |
| Runtime control | Managed runtime is fine | Native dependencies, a custom OS image, sidecars (agents, proxies) |
| Edge protection | Stage throttling, JWT authorizer; **no WAF on HTTP APIs** (needs a REST API or CloudFront in front) | WAF directly on the ALB |
| Concurrency limits | Shares the account's regional Lambda concurrency with every other function | Bounded by `maxTasks` and the subnet's IP space |
| Operations | No patching, no capacity, nothing to drain | Image patching, scaling policies, health checks, draining |
| Local development | Handlers are plain functions; tested in-process | The real image runs in docker compose |

Things that are the same either way, and so do not decide it: DynamoDB, SQS, the workers, IAM per caller, KMS, alarms on 5xx, p99 and saturation, and the CI/CD path.

## Consequences

- The core/adapter split costs a little indirection (`LinksApi` returns a neutral `ApiResult` that each adapter translates), and pays for itself the first time the service moves or is tested without AWS.
- Idempotency keys are shared across front doors (a fixed Powertools key prefix), so a client retrying through the other door does not create a second link. That only matters while both run, for example during a migration.
- What the comparison does not capture: team skills, existing platform (a team already running ECS or EKS has paid for most of the Fargate floor), and compliance rules that require WAF on every public endpoint. Those often decide it before cost does.
