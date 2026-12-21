# 3. Deployments: rolling with circuit breaker and alarms, not CodeDeploy blue/green

**Status:** accepted

## Context

A bad release should stop and reverse on its own, without a human watching a console. ECS offers two models: the ECS rolling deployment controller (with the deployment circuit breaker and CloudWatch deployment alarms), and blue/green through CodeDeploy (two target groups, test listener, traffic shifting, lifecycle hooks). Lambda has the equivalent choice between replacing `$LATEST` and CodeDeploy canary or linear shifting on an alias.

## Decision

**Fargate:** rolling deployments with `minHealthyPercent: 100` and `maxHealthyPercent: 200` (capacity never drops), the circuit breaker with rollback (catches tasks that never become healthy), and the 5xx alarm as a deployment alarm with rollback (catches tasks that are healthy but failing requests).

**Lambda:** direct updates. The functions are small, the API returns 5xx through the same alarm, and rollback is redeploying the previous commit ([rollback runbook](../runbooks/rollback.md)).

## When to switch to blue/green

Use CodeDeploy when any of these matter more than the extra moving parts:

- You need to test the new version on a **test listener** before any user traffic reaches it, or run hooks (smoke tests, migrations) between shifting steps.
- You want **canary or linear traffic shifting** (for example 10% for 10 minutes) rather than whole-task replacement.
- Instant rollback matters: blue/green keeps the old task set running until the shift completes, so rollback is a listener change, not a new deployment.

What it costs here: a second target group and test listener on the ALB, a CodeDeploy application and deployment group, an IAM role for CodeDeploy, and `deploymentController: CODE_DEPLOY` on the service, which disables the circuit breaker and deployment alarms (CodeDeploy's own alarm-based rollback replaces them). In CDK, `aws-codedeploy`'s `EcsDeploymentGroup` wires it; ECS also has a built-in blue/green strategy that does not need CodeDeploy, which is worth checking first. For Lambda, the equivalent is an alias plus `LambdaDeploymentGroup` with `LambdaDeploymentConfig.CANARY_10PERCENT_5MINUTES` and the error alarm attached.

## Consequences

- A release that is healthy for its first few minutes and degrades slowly is not caught by either mechanism; that is what the latency and saturation alarms and a human are for.
- Rolling deployments briefly run old and new tasks side by side. Every change must be backward compatible for one deployment, which the single-table design makes easy (new attributes only, never renames).
