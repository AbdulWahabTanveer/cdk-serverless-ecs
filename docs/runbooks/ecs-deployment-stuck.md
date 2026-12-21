# ECS deployment stuck or failing

Symptoms: the deploy job has been on `Links-<stage>-Fargate` for more than 15 minutes; `UnhealthyTargets` or `RunningBelowMinimum` alarms; the circuit breaker rolled a deployment back.

## 1. What is ECS doing?

```bash
aws ecs describe-services --cluster links-<stage> --services links-<stage>-api \
  --query 'services[0].{deployments:deployments[].{status:status,rollout:rolloutState,running:runningCount,desired:desiredCount,failed:failedTasks},events:events[:8].message}'
```

Why tasks stopped:

```bash
for t in $(aws ecs list-tasks --cluster links-<stage> --desired-status STOPPED --query 'taskArns[:5]' --output text); do
  aws ecs describe-tasks --cluster links-<stage> --tasks "$t" \
    --query 'tasks[0].{stopped:stoppedReason,container:containers[0].reason,exit:containers[0].exitCode}'
done
```

## 2. Common causes

| Stopped reason / event | Cause | Fix |
|---|---|---|
| `CannotPullContainerError` | No route to ECR (NAT gateway down or deleted), or the execution role lost ECR permissions | Check the NAT gateways and the private route tables; roll back the IAM change |
| `exec format error` in the container log | An x86 image on the ARM64 task | The image asset is built with `Platform.LINUX_ARM64`; a deploy from an x86 machine needs Docker buildx with QEMU. The deploy workflow builds on an ARM runner |
| `ResourceInitializationError: unable to pull secrets` | The execution role cannot read the salt (secret or KMS permission), or no route to Secrets Manager | `infra/test/fargate.test.ts` covers the grants; check the NAT path |
| Exit code 1 right after start, log says `X is not set` | A missing environment variable (`main.ts` exits on purpose) | Fix the task definition in `fargate-stack.ts` |
| `Task failed container health checks` | The process is up but `/healthz` does not answer within 5 s, often a crash loop | Read `/links/<stage>/fargate` logs for the task |
| `Task failed ELB health checks` but the container check passes | Security group, port or path mismatch between ALB and task | The target group must be HTTP 8080 `/healthz`, allowed from the ALB security group |
| `unable to place a task ... no available IP addresses` | Private subnets out of addresses | Subnets are /22 (about 1,000 addresses each); look for leaked ENIs |
| Deployment `FAILED`, reason mentions an alarm | The 5xx deployment alarm fired and ECS rolled back | Find the error in the logs; the previous version is serving again |

## 3. Unsticking CloudFormation

With the circuit breaker on, ECS reports a failed deployment after at least ten failed task launches and CloudFormation rolls back by itself. If tasks are flapping slowly (healthy for a while, then failing) and the stack just waits:

```bash
aws cloudformation cancel-update-stack --stack-name Links-<stage>-Fargate
```

CloudFormation rolls the service back to the previous task definition. Then fix forward in a PR. Do not delete the service or the stack to "reset" it in prod: deletion protection is on the ALB, and DNS points at it.

## 4. To look inside a running task

ECS Exec is off by default. To turn it on temporarily, set `enableExecuteCommand: true` in `fargate-stack.ts`, add `ssmmessages` permissions to the task role, deploy, and remove both afterwards. The image is minimal (busybox only) and the root filesystem is read-only, so logs are usually the faster route.
