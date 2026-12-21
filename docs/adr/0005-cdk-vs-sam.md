# 5. CDK, not SAM, for this service (SAM version kept for comparison)

**Status:** accepted

## Context

The serverless half could be written in AWS SAM. `sam/template.yaml` is that version, built from the same handlers, and CI validates it with `sam validate --lint`. The Fargate half, the VPC and the OIDC role are outside what SAM adds to plain CloudFormation.

## Decision

Use CDK for the whole service. Keep the SAM template as a reference, checked for drift by `infra/test/sam.test.ts`, not deployed.

| | CDK (`infra/`) | SAM (`sam/template.yaml`) |
|---|---|---|
| Scope | Both front doors, shared data, workers, VPC, ECS, WAF, OIDC role in one typed program | Serverless resources are concise; everything else is plain CloudFormation |
| Per-stage config | A typed `StageConfig`; prod differences are code with tests | Parameters, `Conditions` and `!If` on every differing property |
| Least privilege | `grantTable()` and L2 grants: one line per permission, KMS included | SAM policy templates are short but often broad (`DynamoDBCrudPolicy` includes Scan and DeleteItem); tight policies are written out by hand, as here |
| Repetition | Alarms and dashboards generated in loops (four functions x two alarms) | Each alarm written out; this template has three, CDK generates fourteen for the same half |
| Testing | Jest assertions on the synthesized template, cdk-nag on every synth | `sam validate --lint` (cfn-lint); policy and posture checks need another tool (cfn-guard, checkov) |
| Local run | Handlers tested in-process with mocks; the container via docker compose | `sam local invoke` / `start-api` run the handlers in Lambda-like containers, which is SAM's strongest feature |
| Build | esbuild through `NodejsFunction`, no Docker needed | `sam build` with the esbuild build method |
| Deploy | `cdk deploy`, assets through the bootstrap roles | `sam deploy`, artifacts to a managed bucket |
| Learning curve | TypeScript and the construct model | YAML; closer to the CloudFormation a reviewer already reads |

## Consequences

- A team that only runs Lambda functions and wants `sam local` would be well served by the SAM template as a starting point.
- The two can be combined: CDK for the shared and container parts, SAM for a function-only repository, sharing resources through exported names or SSM parameters.
- Keeping two definitions in sync costs effort. Here the drift test checks handlers, key schema, runtime and the single public route; it would not catch, say, a changed alarm threshold.
