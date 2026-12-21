# Changelog

## 1.0.0

- Links service: create, redirect, stats, daily report. One core (`app/src/core`) behind two adapters: Lambda handlers and a Node HTTP server.
- Serverless front door: HTTP API with a JWT authorizer, one ARM64 function per route, Powertools logging, metrics, tracing and idempotency.
- Container front door: ECS Fargate on Graviton behind an ALB with WAF, circuit breaker and alarm rollback, autoscaling on CPU and requests.
- Shared async path: SQS click queue with partial batch failures and a DLQ, EventBridge Scheduler daily report.
- Shared data: DynamoDB single table and idempotency table, one KMS key per stage, IP salt in Secrets Manager.
- GitHub OIDC deploy role per account, limited to the CDK bootstrap roles.
- Tests: Vitest unit tests with aws-sdk-client-mock, a container integration test against DynamoDB Local and ElasticMQ, Jest assertions and cdk-nag for the CDK app.
- An AWS SAM template of the serverless half, validated in CI.
