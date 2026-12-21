# What it costs on AWS

Estimates, not quotes. Nothing in this repository has been deployed, so there is no bill to read these from. The figures are monthly, us-east-1, at on-demand list prices as published in 2026, before free tiers, taxes and data transfer out to the internet, rounded and given as ranges where usage drives the number. Run your own traffic through the [AWS Pricing Calculator](https://calculator.aws/) before relying on them.

## Traffic assumed

| | per month |
|---|---|
| Redirects (`GET /{code}`) | 3 million (about 1.2 per second on average, peaks around 20 per second) |
| Links created | 30,000 |
| Stats and report reads | 20,000 |
| Click messages | 3 million, consumed in batches of about 6 at this rate (about 500,000 consumer invocations) |

## How the figures were estimated

Unit prices used (check them; they change):

| Item | Unit price |
|---|---|
| HTTP API | $1.00 per million requests |
| Lambda (ARM64) | $0.20 per million requests; $0.0000133 per GB-second |
| DynamoDB on-demand | $0.625 per million write request units; $0.125 per million read request units |
| SQS standard | $0.40 per million requests |
| Fargate (ARM64) | about $0.032 per vCPU-hour; about $0.0036 per GB-hour |
| ALB | about $0.0225 per hour, plus about $0.008 per LCU-hour |
| NAT gateway | about $0.045 per hour, plus $0.045 per GB processed |
| Public IPv4 address | $0.005 per hour each |
| WAF | $5 per web ACL, $1 per rule or rule group, $0.60 per million requests |
| X-Ray | $5 per million traces recorded (first 100,000 free) |
| CloudWatch | $0.50 per GB of logs ingested; $0.30 per custom metric; $0.10 per standard alarm; 3 dashboards free |
| KMS / Secrets Manager | $1 per key; $0.40 per secret |

Usage assumptions: the redirect function runs about 30 ms at 512 MB (one cached secret, one GetItem, one SendMessage); each click costs 1.5 to 4 write units (the visitor mark, plus the counter updates and their GSI write, shared across a batch); a redirect read is half a read unit (eventually consistent, item under 4 KB).

## Shared by both front doors

| | |
|---|---|
| DynamoDB (writes dominate: 4.5 to 12 million WRU) | $3–8 |
| SQS (send, receive, delete) | ~$1.50 |
| Click consumer and daily report Lambda | ~$0.50 |
| KMS key, secret, SNS | ~$1.50 |
| Worker alarms (4) | ~$0.40 |
| **Subtotal** | **≈ $7–12** |

## Path 1: HTTP API + Lambda

| | |
|---|---|
| HTTP API (3.05 million requests) | ~$3 |
| Lambda requests and duration (four API functions) | ~$1.50 |
| X-Ray (default sampling: about one trace per second plus 5%) | $5–13 |
| CloudWatch Logs (API access logs and EMF metric lines; Lambda START/END/REPORT lines are suppressed by the WARN system log level) | ~$1–2 |
| Custom metrics (Powertools: five to ten, including a cold-start metric per function) and alarms (ten) | $2.50–4 |
| **Front door** | **≈ $13–24** |
| **With shared** | **≈ $20–35 a month** |

dev at a fraction of this traffic costs a few dollars: there is nothing billed per hour on this path except the KMS key and secret. X-Ray is the line most worth tuning; a sampling rule at 1–5% cuts it to a dollar or two.

## Path 2: ECS Fargate

| | dev | prod |
|---|---|---|
| Fargate tasks (dev: 1 x 0.25 vCPU / 0.5 GB; prod: 2 x 0.5 vCPU / 1 GB, always on) | ~$7 | ~$29 |
| ALB (hourly + a few LCUs) | ~$20 | ~$22 |
| NAT gateways (dev 1, prod 3) | ~$33 | ~$99 |
| Public IPv4 (ALB nodes + NAT addresses: dev 3, prod 6) | ~$11 | ~$22 |
| WAF (web ACL, 4 rules, 3 million requests) | ~$11 | ~$11 |
| WAF logs and app logs into CloudWatch | ~$3 | ~$3 |
| Container Insights (dev standard, prod enhanced) | $2–5 | $5–20 |
| Alarms (5) | ~$0.50 | ~$0.50 |
| **Front door** | **≈ $85–90** | **≈ $190–205** |
| **With shared** | **≈ $95–100 a month** | **≈ $200–220 a month** |

Container Insights is the least certain line: enhanced observability is priced per observation and grows with task count, so check it against the calculator for your task count.

Almost none of the Fargate figure is compute. The floor (ALB, NAT, IPv4, WAF) is about $70 in dev and $145 in prod before the first request.

## Where they cross

Per extra million requests, the serverless path adds about $1.40 (HTTP API, Lambda requests and duration); the Fargate path adds about $0.60 (WAF) plus tasks, about $14.50 a month each at 0.5 vCPU. How many requests one task serves decides the rest: the scaling target here (1,000 requests per task per minute, about 17 per second) is deliberately conservative, and a DynamoDB-bound Node task usually serves several times that. With the prod floor at about $145, the two cost the same somewhere around 200–300 million requests a month, roughly 75–120 requests per second sustained. Below that, the serverless path is cheaper; well above it, Fargate is. Spiky traffic moves the crossing point up, because Fargate pays for the peak and Lambda pays for the average. [ADR 0001](adr/0001-serverless-or-fargate.md) has the non-cost reasons to choose.

## Ways to spend less

- **Serverless:** sample X-Ray at a few percent; drop the API access log in dev; keep Lambda platform logs at WARN (already set).
- **Fargate in dev:** one task and one NAT gateway (already set); scale the service to zero outside working hours with a scheduled scaling action; or drop WAF in dev (keep it in prod).
- **Fargate in prod:** two NAT gateways across three AZs if a short cross-AZ egress dependency is acceptable; Compute Savings Plans cover Fargate and Lambda alike.
- **Both:** delete the front door you do not use. Each stack is independent of the other ([architecture](architecture.md)).
