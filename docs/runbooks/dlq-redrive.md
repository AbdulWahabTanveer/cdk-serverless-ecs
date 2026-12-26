# Click queue: DLQ, backlog, failed report

Redirects keep working whatever happens here. Only the statistics are late.

Find out why messages failed, in `/aws/lambda/links-<stage>-record-clicks`:

```
fields @timestamp, message, messageId, code, error.name, error.message
| filter level in ["WARN", "ERROR"]
| sort @timestamp desc
```

- `malformed click message`: a producer bug or a manual test. Fix it and purge the DLQ.
- throttling errors: a hot day partition in the `byDay` index. Redrive after the spike.
- `AccessDeniedException`, often on KMS: a deploy changed a permission. [Roll back](bad-release.md), then redrive.

Redrive slowly:

```bash
DLQ_ARN=arn:aws:sqs:us-east-1:<account>:links-<stage>-clicks-dlq
aws sqs start-message-move-task --source-arn "$DLQ_ARN" --max-number-of-messages-per-second 50
aws sqs list-message-move-tasks --source-arn "$DLQ_ARN"
```

Clicks count on the day they happened. If that day's report already exists, rebuild it as below. The DLQ keeps messages for 14 days.

**Backlog with an empty DLQ** means the consumer is healthy and too slow. It's capped at five batches at a time (`maxConcurrency` in `workers-stack.ts`). Raise it if the traffic is here to stay.

**DailyReportFailed**: fix the error in `/aws/lambda/links-<stage>-daily-report`, then run it by hand. It overwrites, so running it twice is safe.

```bash
aws lambda invoke --function-name links-<stage>-daily-report \
  --cli-binary-format raw-in-base64-out --payload '{"day":"<yyyy-mm-dd>"}' /dev/stdout
```

Purge `links-<stage>-schedule-dlq` afterwards or the alarm stays on.
