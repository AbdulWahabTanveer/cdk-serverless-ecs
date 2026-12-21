# Lambda throttling

Alarms: `links-<stage>-serverless-<Function>Throttles`, often together with `-ApiLatencyP99` or `-Api5xx`.

## 1. Which throttle is it?

| Signal | Meaning |
|---|---|
| API `4xx` up, Lambda `Throttles` flat | The **API stage throttle** is rejecting with 429 before Lambda is called. That is the guard working. Is it a real traffic increase or abuse? |
| Lambda `Throttles` up on one function | That function hit its **reserved concurrency** (if set in config) or its share of the account limit |
| `Throttles` up on many functions, account-wide | The **account's regional concurrency** is exhausted, possibly by something outside this service |
| `Throttles` in the first seconds of a spike only | Lambda's **scaling rate** (each function adds up to 1,000 concurrent executions every 10 seconds) |

The `links-<stage>-serverless` dashboard has throttles and concurrent executions per function. Account-wide:

```bash
aws cloudwatch get-metric-statistics --namespace AWS/Lambda --metric-name ConcurrentExecutions \
  --start-time "$(date -u -d '-1 hour' +%FT%TZ)" --end-time "$(date -u +%FT%TZ)" --period 60 --statistics Maximum
aws lambda get-account-settings --query AccountLimit        # ConcurrentExecutions and UnreservedConcurrentExecutions
```

New accounts can start with a low concurrency quota. `aws service-quotas get-service-quota --service-code lambda --quota-code L-B99A9384` shows the current value.

## 2. Find who is using the concurrency

Concurrency = requests per second x average duration. A doubling of duration doubles concurrency at the same traffic, so check `Duration` p99 next to `ConcurrentExecutions`:

- **Duration up:** a slow dependency. DynamoDB throttling (`ThrottledRequests` on the table) or a slow Secrets Manager call on cold starts. Fix the dependency; throttles follow.
- **Requests up on this service:** real growth or abuse. For abuse, lower the stage throttle (below); for growth, raise limits.
- **Another workload** in the account took the concurrency: give that workload a reserved concurrency so it cannot starve the rest.

The click consumer cannot cause this: it is capped at five concurrent batches by the event source mapping.

## 3. Mitigate

In order of preference:

1. **Shed load at the edge:** lower `api.rateLimit`/`burstLimit` for the stage in `infra/lib/config.ts` and deploy. In an emergency, change it directly and follow with the commit:
   ```bash
   aws apigatewayv2 update-stage --api-id <api-id> --stage-name '$default' \
     --default-route-settings ThrottlingRateLimit=100,ThrottlingBurstLimit=200
   ```
2. **Protect the redirect path** (the one users notice) by capping a noisy neighbour: `aws lambda put-function-concurrency --function-name <other> --reserved-concurrent-executions <n>`.
3. **Ask for more:** a Service Quotas increase for Lambda concurrent executions. Usually approved, not instant.
4. **Provisioned concurrency** helps cold-start latency, not throttling: it comes out of the same account limit.

## 4. Afterwards

Move whatever was changed by hand into `infra/lib/config.ts` (or revert it), and note the traffic level that caused it in the alarm thresholds if they were too late or too early.
