# 4. NAT strategy for the Fargate VPC

**Status:** accepted

## Context

Fargate tasks in private subnets need outbound HTTPS to SQS, Secrets Manager, ECR, CloudWatch Logs and the JWT issuer's JWKS endpoint. At this service's size, the network costs more than the compute: a NAT gateway is about $33 a month per AZ before data processing, plus about $3.65 a month for its public IPv4 address. The serverless path has no VPC and none of this cost.

Options, roughly in order of cost:

| Option | Monthly cost (approx.) | Trade-off |
|---|---|---|
| Tasks in public subnets with public IPs, no NAT | IPv4 only (~$3.65 per task) | Tasks get internet-routable addresses (still locked by security groups); every scale-out adds an IP charge; fails most security reviews |
| A NAT instance (for example a small Graviton instance) | ~$3–8 | Your own patching, failover and bandwidth limits |
| **One NAT gateway** | ~$33 + $0.045/GB | All AZs depend on one AZ's NAT |
| **One NAT gateway per AZ** | ~$33 per AZ + $0.045/GB | No cross-AZ dependency for egress |
| Interface endpoints instead of NAT | ~$7.30 per endpoint per AZ, + data | Five services x 3 AZs is more than three NAT gateways, and the JWKS endpoint still needs internet egress |

## Decision

- **dev:** one NAT gateway (`natGateways: 1`). An AZ outage in dev is acceptable.
- **prod:** one NAT gateway per AZ (three), so losing an AZ does not take egress away from the other two.
- **Both:** free gateway endpoints for **DynamoDB** and **S3**. DynamoDB is the busiest dependency (every request), and ECR serves image layers from S3, so the largest traffic never touches the NAT.
- No interface endpoints: at this traffic, NAT data processing on SQS and log traffic is cents a month, well below the endpoints' hourly charge.

Configured per stage in `infra/lib/config.ts`; asserted in `infra/test/fargate.test.ts`.

## Consequences

- Revisit when NAT data processing becomes a visible line on the bill (log volume is the usual cause): interface endpoints for CloudWatch Logs and SQS then pay for themselves.
- If the JWT issuer were reachable privately, or JWKS keys were fetched at deploy time, prod could drop internet egress entirely and use interface endpoints only.
- AWS has been adding NAT options (for example regional NAT gateways); check what is available in the region before copying this.
