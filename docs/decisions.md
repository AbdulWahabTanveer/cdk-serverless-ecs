# Decisions

## Lambda or Fargate

I'd start a service like this on Lambda. At a few million requests a month it comes out around $20 to $35, most of that X-Ray, and it's close to free when nobody is using it. The Fargate version costs about $145 a month in prod before the first request, because the load balancer, three NAT gateways, public IPv4 addresses and WAF bill by the hour.

I'd go straight to Fargate if any of these were true:

- steady traffic above roughly 75 to 120 requests a second, where per-request pricing overtakes the fixed cost ([cost.md](cost.md))
- requests longer than 30 seconds, streaming, or WebSockets on the same port
- a relational database that needs a long-lived connection pool
- a hard rule that every public endpoint sits behind WAF, because HTTP APIs can't have one
- a team that already runs ECS and has paid for most of that floor

Keeping the logic in `app/src/core` costs a bit of indirection. It means changing your mind later is a new adapter and not a rewrite.

## One DynamoDB table

The access patterns are fixed, so one table covers all of them.

| Item | pk | sk |
|---|---|---|
| Link and totals | `LINK#<code>` | `LINK` |
| Clicks on a day | `LINK#<code>` | `DAY#<yyyy-mm-dd>` |
| Visitor seen today | `VISIT#<code>#<day>` | visitor hash |
| Daily report | `REPORT#<day>` | `TOP` |

`DAY#` sorts before `LINK`, so one descending query returns the link and its most recent days. Only day items carry `gsi1pk`, which keeps the `byDay` index small and sorted by clicks: the report is one query for the top 10.

Two weak spots:

- Every counter update of a day hits the same index partition. The consumer batches 50 clicks into one write per link, so this is fine for now. At much higher volume I'd split the key into `DAY#<day>#<n>` and merge the shards when building the report.
- The counters aren't exact. SQS can deliver twice, and a batch that fails between two writes is retried. A retry can count a click twice on the day item, or miss a unique visitor because the visitor mark from the first try is already there. Fixing it takes a transaction or one more write per click, which I wouldn't pay for click stats.

If the product needed ad-hoc queries over clicks, I'd use Postgres.

## Rollback without CodeDeploy

ECS does rolling deploys with the circuit breaker on, plus the 5xx alarm as a deployment alarm. The breaker catches tasks that never get healthy and the alarm catches healthy tasks that return errors. Lambda functions are updated in place, and rolling back means deploying the previous commit.

Blue/green would be better if a bad release has to be reversed in seconds, or if you want to test on a private listener first. It needs a second target group and more moving parts. For this service that isn't worth it.

## NAT

Tasks need outbound HTTPS for SQS, ECR, logs and the identity provider's keys. Dev has one NAT gateway, prod has one per AZ so that losing an AZ doesn't cut off the other two. DynamoDB and S3 go through gateway endpoints, which are free and carry most of the traffic.

Interface endpoints for the rest would cost more than the NAT gateways at this size, and the identity provider is on the internet anyway. I'd look again if NAT data processing became visible on the bill.
