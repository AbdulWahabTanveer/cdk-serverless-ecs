# DLQ redrive and click backlog

Alarms: `links-<stage>-workers-ClickDlqNotEmpty`, `-ClickBacklog`, `-RecordClicksErrors`, `-DailyReportFailed`.

Clicks only ever affect statistics. Redirects keep working whatever the queue does, so this is never an outage; it is a data-freshness problem.

## 1. Why are messages failing?

Malformed messages and failed counter updates are logged by the consumer. CloudWatch Logs Insights on `/aws/lambda/links-<stage>-record-clicks`:

```
fields @timestamp, message, messageId, code, error.name, error.message
| filter level in ["WARN", "ERROR"]
| sort @timestamp desc
| limit 50
```

Look at a few parked messages without removing them (they reappear after the visibility timeout):

```bash
DLQ=$(aws sqs get-queue-url --queue-name links-<stage>-clicks-dlq --query QueueUrl --output text)
aws sqs receive-message --queue-url "$DLQ" --max-number-of-messages 5 --visibility-timeout 30
```

| What you see | Cause | Action |
|---|---|---|
| `malformed click message` | A producer sent something that is not a click event (a bug, or a manual test) | Fix the producer. Purge the DLQ: `aws sqs purge-queue --queue-url "$DLQ"` |
| `counter update failed` with `ProvisionedThroughputExceededException` or `ThrottlingException` | DynamoDB throttled (a hot day partition on the byDay index, see ADR 0002) | Redrive once the spike is over; if it recurs, shard the index key |
| `AccessDeniedException` (often on KMS) | A permission change in a deploy | Roll back ([rollback](rollback.md)), then redrive |
| Task timed out / `RecordClicksErrors` | The whole batch failed: slow DynamoDB, or a code bug | Fix or roll back, then redrive |

## 2. Redrive

After the cause is fixed, move the messages back to the main queue at a gentle rate:

```bash
SRC=$(aws sqs get-queue-attributes --queue-url "$DLQ" --attribute-names QueueArn --query Attributes.QueueArn --output text)
DST=$(aws sqs get-queue-attributes --queue-url "$(aws sqs get-queue-url --queue-name links-<stage>-clicks --query QueueUrl --output text)" \
      --attribute-names QueueArn --query Attributes.QueueArn --output text)
aws sqs start-message-move-task --source-arn "$SRC" --destination-arn "$DST" --max-number-of-messages-per-second 50
aws sqs list-message-move-tasks --source-arn "$SRC"     # watch until COMPLETED
```

Redriven clicks are counted on the day they happened (the event carries its day), not the day they were redriven. If the daily report for that day was already built, rebuild it (below).

The DLQ keeps messages for 14 days; after that they are gone.

## 3. Backlog without failures

`ClickBacklog` alone (oldest message over 15 minutes, DLQ empty) means the consumer is healthy but too slow. It is capped at five concurrent batches (`maxConcurrency` in `infra/lib/workers-stack.ts`) to protect DynamoDB and the account's Lambda concurrency. Raise it in code and deploy if the backlog is sustained traffic, not a one-off spike.

## 4. A failed daily report

`DailyReportFailed` means the scheduler gave up after three retries and parked the event in `links-<stage>-schedule-dlq`. Find the error in `/aws/lambda/links-<stage>-daily-report`, fix it, then build the report by hand (the write is an overwrite, so re-running is safe):

```bash
aws lambda invoke --function-name links-<stage>-daily-report \
  --cli-binary-format raw-in-base64-out --payload '{"day":"2026-12-21"}' /dev/stdout
aws sqs purge-queue --queue-url "$(aws sqs get-queue-url --queue-name links-<stage>-schedule-dlq --query QueueUrl --output text)"
```
