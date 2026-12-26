# What it would cost

Estimates from the 2026 us-east-1 price list. Nothing is deployed, so there is no bill to compare with. Check your own traffic in the [AWS calculator](https://calculator.aws/).

I assumed 3 million redirects a month (a bit over one a second, peaks around 20), 30,000 new links and 20,000 stats reads.

| Per month | Serverless | Fargate dev | Fargate prod |
|---|---|---|---|
| HTTP API and Lambda, or tasks | ~$4.50 | ~$7 | ~$29 |
| ALB | | ~$20 | ~$22 |
| NAT gateways (1 in dev, 3 in prod) | | ~$33 | ~$99 |
| Public IPv4 | | ~$11 | ~$22 |
| WAF | | ~$11 | ~$11 |
| X-Ray, metrics, logs, alarms | $9–19 | $6–9 | $9–24 |
| DynamoDB, SQS, consumer, KMS key, secret | $7–12 | $7–12 | $7–12 |
| Total | $20–35 | $95–100 | $200–220 |

Almost none of the Fargate bill is compute. In prod about $145 of it is there before the first request.

Each extra million requests adds about $1.40 on the serverless side (API Gateway, Lambda and its request charge). On Fargate it adds about $0.60 of WAF, plus a task at $14.50 whenever one is needed. That puts the crossover somewhere around 200 to 300 million requests a month, or 75 to 120 a second sustained. How many requests one task can serve moves that number a lot and I haven't load-tested it. Spiky traffic moves it up, since Fargate pays for the peak.

What I'd cut first: sample X-Ray at a few percent on the serverless side. On Fargate, drop WAF in dev and scale dev to zero at night.
