# Architecture

One small service, a URL shortener with click statistics, deployed two ways from one CDK app. Both front doors share the same table, queue, workers and code, so the only thing that differs between them is how a request reaches `app/src/core`.

| Route | Auth | What it does |
|---|---|---|
| `POST /links` | JWT | Creates a short link. Optional `Idempotency-Key` header: a retry with the same key returns the same link; the same key with a different body gets 422. |
| `GET /{code}` | public | 302 to the target, and queues a click event. 404 for unknown codes, 410 for expired links. |
| `GET /links/{code}/stats` | JWT | Total clicks and unique visitors, and the last 30 days. |
| `GET /reports/{day}` | JWT | The top links of a UTC day, frozen shortly after midnight by the scheduled job. |

## Stacks (per stage, one AWS account each)

```mermaid
flowchart LR
  subgraph Data["Links-&lt;stage&gt;-Data (stateful)"]
    T[(DynamoDB<br/>links table)]
    I[(DynamoDB<br/>idempotency)]
    Q[[SQS clicks]] --> DLQ[[clicks DLQ]]
    S[Secrets Manager<br/>IP salt]
    K[KMS key]
    A[SNS alarms]
  end
  W["Links-&lt;stage&gt;-Workers<br/>click consumer + daily report"] --> Data
  SL["Links-&lt;stage&gt;-Serverless<br/>HTTP API + Lambda"] --> Data
  F["Links-&lt;stage&gt;-Fargate<br/>VPC, ALB + WAF, ECS"] --> Data
  G["Links-&lt;stage&gt;-GitHubDeploy<br/>OIDC role"]
```

Every cross-stack reference points at Data. The two front doors never reference each other or the workers, so either can be deployed, changed or deleted on its own, and a team that picks one deletes the other stack and nothing else. Data has termination protection in prod and is the only stack that holds anything you cannot rebuild.

## Path 1: API Gateway and Lambda

```mermaid
flowchart LR
  C((Client)) -->|HTTPS| API[HTTP API<br/>JWT authorizer<br/>stage throttling]
  API -->|POST /links| CL[create-link]
  API -->|GET /code| R[redirect]
  API -->|GET stats| GS[get-stats]
  API -->|GET reports| GR[get-report]
  CL -->|PutItem| T[(links table)]
  CL -->|Powertools idempotency| I[(idempotency table)]
  R -->|GetItem| T
  R -->|salt, cached 5 min| S[Secrets Manager]
  R -->|SendMessage| Q[[SQS clicks]]
  GS -->|Query| T
  GR -->|GetItem| T
  Q -->|batches of 50, max 5 concurrent| RC[record-clicks]
  RC -->|PutItem visitor marks<br/>UpdateItem counters| T
  Q -.->|after 5 receives| DLQ[[DLQ]]
  EB[EventBridge Scheduler<br/>00:15 UTC] --> DR[daily-report]
  DR -->|Query byDay index<br/>PutItem report| T
  EB -.->|after 3 retries| SDLQ[[schedule DLQ]]
```

- **One function per route**, each with its own role, so the redirect function can read one item and send one message, and nothing else. The IAM is asserted action by action in `infra/test/serverless.test.ts`.
- **No VPC.** DynamoDB, SQS and Secrets Manager are reached over their public endpoints with IAM and TLS. There is no NAT on this path, and no ENI cold-start cost.
- **ARM64, Node.js 24, bundled locally with esbuild.** The AWS SDK is bundled rather than taken from the runtime, so production runs the SDK version the tests ran.
- **Powertools for AWS Lambda:** structured JSON logs with the Lambda context, EMF metrics (`Redirect`, `ClickPublishFailed`, `LinkCreated`, `ClicksRecorded`) with no `PutMetricData` calls, X-Ray subsegments for every AWS SDK call, and idempotency for link creation.
- **Throttling at the edge.** The stage's rate and burst limits (per stage in `infra/lib/config.ts`) return 429 before a request can take Lambda concurrency, which protects the click consumer from a traffic spike on the API.
- **A lost click never fails a redirect.** If SQS is unavailable the redirect still answers 302, logs the error and counts `ClickPublishFailed`.

## Path 2: ECS Fargate

```mermaid
flowchart LR
  C((Client)) -->|HTTPS 443<br/>80 redirects| WAF[WAF<br/>managed rules + rate limit]
  WAF --> ALB[ALB<br/>TLS 1.2+, drops invalid headers]
  subgraph VPC["VPC · public + private subnets per AZ"]
    ALB -->|8080, ALB SG only| T1[task 1]
    ALB --> T2[task N]
    NAT[NAT gateway<br/>1 in dev, 1 per AZ in prod]
    GW[Gateway endpoints<br/>DynamoDB, S3]
  end
  T1 -->|via gateway endpoint| D[(DynamoDB)]
  T1 -->|via NAT| Q[[SQS clicks]]
  T1 -.->|at start, execution role| S[Secrets Manager]
  ECR[(ECR asset)] -.->|image pull: layers via S3 endpoint| T1
  Q --> W[the same record-clicks<br/>function as path 1]
```

- **Same code.** `app/src/server` is a small `node:http` router around the same `LinksApi` the Lambda handlers call, bundled with esbuild into one file, so the image has no `node_modules`. JWTs are checked in-process with `jose` against the same issuer and audience as the API Gateway authorizer.
- **Task hardening:** Graviton (ARM64), read-only root filesystem, non-root user, `init` process for signal handling, egress limited to HTTPS, no public IP, no ECS Exec. The salt is injected from Secrets Manager by the execution role; the task role cannot read secrets at all.
- **Deployments** are rolling with `minHealthyPercent: 100`, the deployment circuit breaker with rollback, and the 5xx alarm attached as a deployment alarm, so a release that passes health checks but starts failing requests is also rolled back. [ADR 0003](adr/0003-deployments.md) covers why not CodeDeploy blue/green.
- **Health checks** are liveness only (`/healthz` does not touch DynamoDB), so a DynamoDB blip cannot make the ALB drain every task at once. Readiness is the target group's healthy threshold after start.
- **Graceful shutdown:** ECS deregisters the task, the ALB drains for 30 s, then SIGTERM; the server stops accepting connections, finishes in-flight requests and exits. Node's keep-alive timeout (65 s) is above the ALB idle timeout (60 s), which avoids the classic intermittent 502.
- **Autoscaling** on CPU (60%) and on requests per target (1,000 per minute). The service is I/O-bound, so the request-count policy is the one that normally acts.
- **Networking** is the expensive part of this path; see [ADR 0004](adr/0004-nat-strategy.md).

## Data model

One table, four item types, one sparse index. Details and the access patterns in [ADR 0002](adr/0002-single-table-design.md).

| Item | pk | sk | Notes |
|---|---|---|---|
| Link | `LINK#<code>` | `LINK` | url, createdAt, expiresAt, ttl, running totals |
| Day counter | `LINK#<code>` | `DAY#<yyyy-mm-dd>` | clicks, uniques, `gsi1pk=DAY#<day>`; TTL after 400 days |
| Visitor mark | `VISIT#<code>#<day>` | `<visitor id>` | conditional put; TTL after 2 days |
| Report | `REPORT#<day>` | `TOP` | top 10 of the day |

`byDay` index: `gsi1pk` + `clicks` (number), projecting `code` and `uniques`. Only day counters have `gsi1pk`, so the index holds nothing else.

## Observability

| Signal | Serverless | Fargate | Workers |
|---|---|---|---|
| 5xx | `AWS/ApiGateway 5xx` | ALB target + ELB 5xx | consumer `Errors` |
| p99 latency | API `Latency` p99 | `TargetResponseTime` p99 | queue age of oldest message |
| Saturation | Lambda `Throttles` per function | CPU at max scale, running tasks below minimum, unhealthy targets | DLQ depth (click and schedule) |
| Dashboard | `links-<stage>-serverless` | `links-<stage>-fargate` | `links-<stage>-workers` |

Every alarm notifies the stage's KMS-encrypted SNS topic on ALARM and OK, treats missing data as fine, and carries a link to its runbook in the description. Subscribe at deploy time with `-c alarmEmail=...`, so no address is kept in the repository. Three dashboards per account fall within CloudWatch's free dashboards.

Tracing differs: Lambda has X-Ray active tracing; the container does not trace. Adding the AWS Distro for OpenTelemetry collector as a sidecar is the usual way; it was left out to keep the task to one container.

## Security, in one place

- GitHub Actions reaches AWS through OIDC; the role trusts one repository and one GitHub environment, and can only assume the CDK bootstrap roles ([deploy runbook](runbooks/deploy.md)).
- One customer-managed KMS key per stage for both tables, all queues, the alarm topic and the secret. CloudWatch is allowed to use it so alarms can publish to the encrypted topic.
- No IAM action wildcards and no AWS managed policies on any role, except the one CDK-internal provider that removes the default security group's rules. `infra/test/security.test.ts` enforces this across every stack of both stages.
- Raw IP addresses are never stored or queued; visitors are a per-day HMAC with a secret salt.
- cdk-nag AwsSolutions runs on every synth. Each accepted finding is acknowledged next to the code with its reason (`acceptFinding` in `infra/lib`); the list is in `cdk.out/<stage>/validation-report.json`.
