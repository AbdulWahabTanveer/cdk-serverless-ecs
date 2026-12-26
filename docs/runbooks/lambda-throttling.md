# Lambda throttling or slow API

If API `4xx` is up and Lambda `Throttles` is flat, that's the API stage limit answering 429, which is what it's for. Decide whether the traffic is real.

If `Throttles` is up, check the account:

```bash
aws lambda get-account-settings --query AccountLimit
```

New accounts can have a very low concurrency limit. If the limit is fine, look at `Duration` next to `ConcurrentExecutions` on the `links-<stage>-serverless` dashboard. Twice the duration is twice the concurrency at the same traffic, so a slow DynamoDB or Secrets Manager shows up here as throttling.

What to do, in this order:

1. Shed load at the stage, then put the same numbers in `infra/lib/config.ts`:
   ```bash
   aws apigatewayv2 update-stage --api-id <api-id> --stage-name '$default' \
     --default-route-settings ThrottlingRateLimit=100,ThrottlingBurstLimit=200
   ```
2. If another workload in the account took the concurrency, cap that one: `aws lambda put-function-concurrency --function-name <other> --reserved-concurrent-executions <n>`.
3. Ask for a higher limit in Service Quotas. It isn't instant.

Provisioned concurrency doesn't help. It comes out of the same limit.
