# Bad release

5xx, latency or unhealthy-task alarms, or a deploy job stuck on the Fargate stack for more than 15 minutes.

## Fargate

ECS has probably rolled back already. Check:

```bash
aws ecs describe-services --cluster links-<stage> --services links-<stage>-api \
  --query 'services[0].{deployments:deployments[].{status:status,rollout:rolloutState,reason:rolloutStateReason,taskDef:taskDefinition,failed:failedTasks},events:events[:8].message}'
```

Still serving the bad version? Go back one revision:

```bash
aws ecs update-service --cluster links-<stage> --service links-<stage>-api --task-definition links-<stage>-api:<previous>
```

Then revert the commit on `main` and deploy, or the next deploy brings it back.

If CloudFormation just waits while tasks flap: `aws cloudformation cancel-update-stack --stack-name Links-<stage>-Fargate`. Don't delete the stack to reset it. DNS points at that load balancer.

Why tasks stop (`aws ecs describe-tasks`, `stoppedReason`):

| Reason | Look at |
|---|---|
| `CannotPullContainerError`, `unable to pull secrets` | NAT gateway and route tables, then the execution role |
| `exec format error` | the image was built for x86; the task is ARM64 |
| exit 1 at once, log says `X is not set` | a missing variable in `fargate-stack.ts` |
| failed ELB health checks only | port 8080, `/healthz`, and the security group from the ALB |

Logs are in `/links/<stage>/fargate`.

## Lambda

Revert on `main` and run the deploy workflow. If CI is down, an administrator can deploy the last good commit:

```bash
git checkout <good-sha> && cd infra && npm ci && npm ci --prefix ../app
npx cdk deploy -c stage=<stage> Links-<stage>-Serverless Links-<stage>-Workers
```

## Bad data

Rolling back code doesn't undo bad writes. Both tables have point-in-time recovery. Restore into a new table and copy back what you need; never swap the table under the stack.
